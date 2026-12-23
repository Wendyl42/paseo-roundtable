const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { RoundtableStore } = require("../server/store.ts");

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "roundtable-"));
  const legacy = path.join(dir, "rooms.json");
  const filename = path.join(dir, "roundtable.sqlite3");
  const folder = path.join(dir, "rooms");
  const stores = [];
  const open = () => { const s = new RoundtableStore(legacy); stores.push(s); return s; };
  const inspect = (fn) => {
    const db = new DatabaseSync(filename);
    try { return fn(db); } finally { db.close(); }
  };
  t.after(async () => {
    for (const s of stores) await s.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, legacy, folder, filename, open, store: open(), inspect,
    file: id => path.join(folder, id + ".json") };
}

const profile = { name: "甲", provider: "local", profileId: "p" };
const input = { workspaceId: "w", members: [profile] };
const message = { text: "傍晚的站台 🐈\n第二段", author: { kind: "user", label: "用户" } };
const legacyRoom = {
  id: "room_old-1", workspaceId: "w", createdAt: "a", updatedAt: "b",
  title: "旧房间", autoTitle: false, messages: [],
  members: [{
    ...profile, id: "mem_old", active: false, agentId: "agent_old", status: "idle",
    lastError: null, seenMessageIds: [], lastCapturedSeq: 0,
  }],
};

test("v1 imports atomically, leaves sources untouched and cannot revive deleted rooms", async t => {
  const { store, legacy, open, inspect } = await fixture(t);
  const raw = JSON.stringify({ version: 1, rooms: [legacyRoom] }, null, 2);
  await fs.writeFile(legacy, raw);
  await fs.writeFile(legacy + ".bak", "older backup");
  assert.deepEqual(await store.getRoom(legacyRoom.id), legacyRoom);
  assert.deepEqual((await open().findByAgentId("agent_old")).room, legacyRoom);
  await store.deleteRoom(legacyRoom.id);
  await store.close();
  assert.equal(await open().getRoom(legacyRoom.id), null);
  assert.equal(await fs.readFile(legacy, "utf8"), raw);
  assert.equal(await fs.readFile(legacy + ".bak", "utf8"), "older backup");
  inspect(db => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  });
});

test("v2 keeps ledger, read order, profile configuration, nulls and non-ASCII text across close", async t => {
  const { dir, folder, file, store, open, inspect } = await fixture(t);
  const room = structuredClone(legacyRoom);
  room.revision = 7;
  room.members[0].seenMessageIds = ["two", "one"];
  room.members[0].options = { nested: [1, null, "你好"] };
  room.members[0].systemPrompt = "profile";
  room.messages = [
    { ...message, text: "中文\0完整", id: "one", createdAt: "c" },
    { ...message, id: "two", createdAt: "d", turnId: null, deliveryId: "d" },
  ];
  room.deliveries = [{
    id: "d", agentId: "agent_old", memberId: "mem_old", turnId: null, createdAt: "t",
    status: "completed", prompt: "EXACT\n输入", messageIds: ["one"], replyMessageId: "two",
  }];
  await fs.mkdir(folder);
  const body = JSON.stringify(room);
  await fs.writeFile(file(room.id), body);
  await fs.writeFile(path.join(dir, "index.json"), "{");
  assert.deepEqual(await store.getRoom(room.id), room);
  await store.close();
  assert.deepEqual(await open().getRoom(room.id), room);
  assert.equal(await fs.readFile(file(room.id), "utf8"), body);
  inspect(db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM member_seen").get().n, 2);
    assert.equal(db.prepare("SELECT status FROM deliveries").get().status, "completed");
    assert.equal(db.prepare("SELECT text FROM messages WHERE position=1").get().text, message.text);
  });
});

test("a bad second room rolls back both rows and schema, and a corrected retry succeeds once", async t => {
  const { store, folder, file, inspect } = await fixture(t);
  await fs.mkdir(folder);
  const a = { ...legacyRoom, id: "a" }, b = { ...legacyRoom, id: "b" };
  await fs.writeFile(file("a"), JSON.stringify(a));
  await fs.writeFile(file("b"), JSON.stringify(b)); // same agent in two rooms
  await assert.rejects(store.ensureLoaded(), /UNIQUE/);
  inspect(db => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n, 0);
  });
  await fs.writeFile(file("b"), JSON.stringify({ ...b, members: [] }));
  await store.ensureLoaded();
  assert.equal((await store.listRooms("w")).length, 2);
});

test("invalid v1/v2, missing bodies and conflicting sources block migration without overwriting", async t => {
  const { store, legacy, file, folder, dir } = await fixture(t);
  for (const raw of ["{", '{"version":2,"rooms":[]}', JSON.stringify({ version: 1, rooms: [legacyRoom, {}] }),
    JSON.stringify({ version: 1, rooms: [{ ...legacyRoom, id: "../escape" }] }),
    JSON.stringify({ version: 1, rooms: [legacyRoom, legacyRoom] })]) {
    await fs.writeFile(legacy, raw);
    await assert.rejects(store.createRoom(input));
    assert.equal(await fs.readFile(legacy, "utf8"), raw);
  }
  await fs.writeFile(legacy, JSON.stringify({ version: 1, rooms: [legacyRoom] }));
  await fs.mkdir(folder);
  await fs.writeFile(file(legacyRoom.id), "{");
  await assert.rejects(store.ensureLoaded());
  await fs.writeFile(file(legacyRoom.id), JSON.stringify({ ...legacyRoom, title: "conflict" }));
  await assert.rejects(store.ensureLoaded(), /同名/);
  await fs.writeFile(path.join(dir, "index.json"), JSON.stringify({version:2,rooms:[{summary:{id:"missing"}}]}));
  await assert.rejects(store.ensureLoaded(), /缺失/);
});

test("concurrent mutations serialize, false and thrown edits roll back, events exclude prompts", async t => {
  const { store, open } = await fixture(t);
  const { id, members } = await store.createRoom(input);
  const events = [];
  store.subscribe(({ room }) => events.push(room));
  const delivery = {
    id: "d", memberId: members[0].id, status: "queued", agentId: "agent", turnId: null,
    prompt: "PRIVATE", messageIds: [], createdAt: "a",
  };
  await store.mutateRoom(id, room => { room.members[0].agentId = "agent"; room.deliveries = [delivery]; });
  await store.mutateRoom(id, room => { room.members = []; return false; });
  await assert.rejects(store.mutateRoom(id, room => { room.members = []; throw Error("stop"); }));
  await Promise.all(Array.from({ length: 10 }, (_, n) =>
    store.appendMessage(id, { ...message, text: String(n), deliveryId: "d" })));
  assert.deepEqual(events.map(e => e.revision), Array.from({ length: 11 }, (_, i) => i + 2));
  assert.ok(events.every(e => !("deliveries" in e)));
  const restarted = open();
  assert.deepEqual(await restarted.listInterruptedRoomIds(), [id]);
  const { room } = await restarted.findByAgentId("agent");
  assert.deepEqual(room.deliveries, [delivery]);
  assert.deepEqual(room.messages.map(m => m.text), [..."0123456789"]);
  await restarted.mutateRoom(id, draft => { draft.members = []; });
  assert.equal(await store.findByAgentId("agent"), null);
  assert.equal((await store.getRoom(id)).members.length, 0);
});

test("SQL constraint failures roll back metadata and body, without cache or event leaks", async t => {
  const { store, inspect, open } = await fixture(t);
  const initial = await store.createRoom(input);
  const events = [];
  store.subscribe(event => events.push(event));
  inspect(db => db.exec(`CREATE TRIGGER fail_message BEFORE INSERT ON messages BEGIN
    SELECT RAISE(ABORT,'simulated failure'); END;`));
  await assert.rejects(store.appendMessage(initial.id, message), /simulated failure/);
  assert.deepEqual(await store.getRoom(initial.id), initial);
  assert.deepEqual(await open().getRoom(initial.id), initial);
  assert.equal((await store.listRooms("w"))[0].messageCount, 0);
  assert.deepEqual(events, []);
  inspect(db => db.exec("DROP TRIGGER fail_message"));
  await store.appendMessage(initial.id, message);
  assert.equal(events.length, 1);
});

test("appends never rewrite old rows; detach preserves history, delete cascades only its room", async t => {
  const { store, inspect, open } = await fixture(t);
  const { id, members } = await store.createRoom(input);
  const other = await store.createRoom({ ...input, workspaceId: "other" });
  await store.appendMessage(id, message, (draft, created) => {
    draft.members[0].seenMessageIds = [created.id];
    draft.deliveries = [{ id: "d", memberId: members[0].id, status: "completed", agentId: "agent",
      turnId: "t", prompt: "p", messageIds: [created.id], createdAt: "date" }];
  });
  inspect(db => {
    for (const table of ["member_seen","messages","deliveries"]) {
      for (const action of ["UPDATE","DELETE"]) {
        db.exec(`CREATE TRIGGER no_${action}_${table} BEFORE ${action} ON ${table}
          BEGIN SELECT RAISE(ABORT,'unexpected rewrite'); END;`);
      }
    }
  });
  await store.appendMessage(id, message, (draft, created) => draft.members[0].seenMessageIds.push(created.id));
  assert.equal((await open().getRoom(id)).members[0].seenMessageIds.length, 2);
  inspect(db => {
    for (const table of ["member_seen","messages","deliveries"]) {
      for (const action of ["UPDATE","DELETE"]) db.exec(`DROP TRIGGER no_${action}_${table}`);
    }
  });
  await store.mutateRoom(id, draft => { draft.members = []; });
  assert.equal((await open().getRoom(id)).deliveries.length, 1);
  await store.deleteRoom(id);
  inspect(db => {
    for (const table of ["member_seen", "messages", "deliveries"]) {
      assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, 0);
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
  assert.deepEqual(await store.getRoom(other.id), other);
});

test("separate connections observe commits; operations use SQLite after first import", async t => {
  const { store, open, legacy } = await fixture(t);
  const { id } = await store.createRoom(input);
  await fs.writeFile(legacy, "ignored after cutover");
  const second = open();
  await second.ensureLoaded();
  const read = t.mock.method(fs, "readFile");
  await Promise.all([store.appendMessage(id, message), second.appendMessage(id, { ...message, text: "  line\n  two " + "a".repeat(100) })]);
  const final = await store.getRoom(id);
  assert.deepEqual(await second.getRoom(id), final);
  assert.equal(final.messages.length, 2);
  assert.equal((await second.listRooms("w"))[0].preview, "line two " + "a".repeat(71));
  assert.equal(read.mock.callCount(), 0);
});

test("missing, foreign and newer databases cannot silently import stale backups", async t => {
  const { store, open, legacy, filename, inspect } = await fixture(t);
  await fs.writeFile(legacy, JSON.stringify({version:1,rooms:[legacyRoom]}));
  await store.ensureLoaded();
  await store.close();
  await assert.rejects(store.getRoom(legacyRoom.id), /关闭/);
  inspect(db => db.exec("PRAGMA user_version=999"));
  await assert.rejects(open().ensureLoaded(), /版本/);
  inspect(db => db.exec("PRAGMA user_version=1; PRAGMA application_id=123"));
  await assert.rejects(open().ensureLoaded(), /版本/);
  await fs.unlink(filename);
  await assert.rejects(open().ensureLoaded(), /缺失/);
  await fs.writeFile(filename, "");
  await assert.rejects(open().ensureLoaded(), /数据库为空/);
});

test("committed WAL frames are recovered before checkpoint, even without shared memory", async t => {
  const { store, dir, filename, inspect } = await fixture(t);
  const room = await store.createRoom(input);
  inspect(db => assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0));
  const { room: updated } = await store.appendMessage(room.id, message);
  assert.ok((await fs.stat(filename + "-wal")).size > 32);
  // Model the files left after a process stops. No concurrent writes during this copy.
  const recovery = path.join(dir, "recovery");
  await fs.mkdir(recovery);
  for (const suffix of ["", "-wal", ".ready"]) {
    await fs.copyFile(filename + suffix, path.join(recovery, "roundtable.sqlite3" + suffix));
  }
  const next = new RoundtableStore(path.join(recovery, "rooms.json"));
  try { assert.deepEqual(await next.getRoom(room.id), updated); }
  finally { await next.close(); }
});

test("an aborted mutation cannot alter immutable history or the committed read marks", async t => {
  const { store, open } = await fixture(t);
  const { id } = await store.createRoom(input);
  const { room } = await store.appendMessage(id, message);
  await assert.rejects(store.mutateRoom(id, draft => {
    draft.members[0].seenMessageIds.push(draft.messages[0].id);
    draft.messages[0] = { ...draft.messages[0], text: "changed" };
  }), /只允许追加/);
  assert.deepEqual(await store.getRoom(id), room);
  assert.deepEqual(await open().getRoom(id), room);
});
