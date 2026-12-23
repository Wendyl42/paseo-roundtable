// npm run bench:storage — measure WAL growth with controlled checkpoints.
// The figures include SQLite page/frame overhead, not physical I/O or network traffic.
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { RoundtableStore } = require("../server/store.ts");
const { RoundtableOrchestrator } = require("../server/orchestrator.ts");

const profiles = ["A","B","C"].map(id => ({ id, name: id, provider: "mock", model: "example" }));
const createdAt = "2026-12-13T01:01:01.000Z";

function historicalRoom(n, length = 1000) {
  const members = profiles.map(p => ({
    id: "mem_" + p.id, profileId: p.id, name: p.name, provider: p.provider, model: p.model,
    agentId: "old" + n + p.id, active: true, status: "idle", lastError: null,
    seenMessageIds: [], lastCapturedSeq: 0,
  }));
  const messages = Array.from({ length }, (_, i) => {
    const m = members[i % 3];
    const author = i % 4 === 0 ? { kind: "user", label: "用户" } : {
      kind: "member", memberId: m.id, agentId: m.agentId, name: m.name, profileId: m.profileId,
      provider: m.provider, model: m.model,
    };
    return { id: "msg_" + String(i).padStart(10,"0"), text: "日".repeat(300),
      author, createdAt, turnId: i % 4 ? "t" + i : null };
  });
  for (const m of members) m.seenMessageIds = messages.map(msg => msg.id);
  return {
    id: "room_" + n, workspaceId: "old", title: "历史", autoTitle: false,
    createdAt, updatedAt: createdAt, members, messages,
  };
}


async function measure(count, activeLength = 0) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "roundtable-bench-"));
  const file = path.join(dir, "rooms.json");
  const sqlitePath = path.join(dir, "roundtable.sqlite3");
  const handles = new Map();
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    workspaces: { ref: () => ({ agents: { create: async ({ agentId, clientMessageId }) => {
      const handle = {
        id: agentId, waitForFinish: () => new Promise(() => {}),
        timeline: { refetch: async () => ({ entries: [
          { turnId: agentId, seqEnd: 1, item: { type: "user_message", clientMessageId } },
          { turnId: agentId, seqEnd: 2, item: { type: "assistant_message", text: "答".repeat(300) } },
        ] }) },
      };
      handles.set(agentId, handle);
      return handle;
    } } }) },
    agents: { ref: id => handles.get(id) },
  };

  const store = new RoundtableStore(file);
  const o = new RoundtableOrchestrator(store);
  let probe;
  try {
    const rooms = Array.from({ length: count }, (_, i) => historicalRoom(i));
    if (activeLength) rooms.push(historicalRoom("active", activeLength));
    await fs.writeFile(file, JSON.stringify({ version: 1, rooms }));
    await store.ensureLoaded();
    probe = new DatabaseSync(sqlitePath);
    function resetWal() {
      const result = probe.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      assert.equal(result.busy, 0);
    }
    async function measureWal() {
      const bytes = (await fs.stat(sqlitePath + "-wal")).size;
      assert(bytes > 32);
      return bytes;
    }
    if (activeLength) {
      const id = "room_active";
      await store.getRoom(id);
      resetWal();
      const start = performance.now();
      await store.appendMessage(id, { text: "追加".repeat(150), author: { kind: "user", label: "用户" } });
      const ms = performance.now() - start;
      const appendWal = await measureWal();
      const countAfter = probe.prepare("SELECT count(*) AS n FROM messages WHERE room_id=?").get(id);
      assert.equal(countAfter.n, activeLength + 1);
      return { activeLength, appendWal, appendMs: +ms.toFixed(2) };
    }
    assert.deepEqual(await store.listRooms("new"), []);
    resetWal();
    const { id } = await o.createRoom(paseo, { workspaceId: "new", profileIds: profiles.map(p => p.id) });
    const createWal = await measureWal();
    resetWal();
    await o.sendUserMessage(paseo, { roomId: id, text: "新的话题" });
    for (let i = 0; !(await store.getRoom(id)).members.every(m => m.agentId); i++) {
      if (i > 300) throw new Error("dispatch timeout");
      await delay(5);
    }
    await Promise.all([...handles.keys()].map(a => o.captureAgentTurn(paseo, a, a, {kind:"completed"})));
    assert.equal((await store.getRoom(id)).messages.length, 4);
    const firstRoundWal = await measureWal();
    assert.equal(probe.prepare("SELECT count(*) AS n FROM messages WHERE room_id != ?").get(id).n, count * 1000);
    return { idleRooms: count, createWal, firstRoundWal };
  } finally {
    o.dispose();
    probe?.close();
    await store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

(async () => {
  for (const n of [0, 5, 20, 50]) console.log(await measure(n));
  for (const n of [100, 1000, 10000]) console.log(await measure(0, n));
})().catch(err => { console.error(err); process.exitCode = 1; });
