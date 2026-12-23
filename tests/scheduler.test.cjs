const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { RoundtableStore } = require("../server/store.ts");
const { RoundtableOrchestrator } = require("../server/orchestrator.ts");

async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    const result = await predicate();
    if (result) return result;
    await delay(5);
  }
  throw new Error("Condition not reached: " + predicate);
}

async function setup(t, count = 1) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "roundtable-test-"));
  const file = path.join(dir, "rooms.json");
  const store = new RoundtableStore(file);
  const o = new RoundtableOrchestrator(store);
  t.after(async () => {
    o.dispose();
    await store.close();
    await fs.rm(dir, { recursive: true });
  });
  const handles = [];
  const profiles = ["A", "B", "C"].map((name) => ({
    name, id: name, provider: "fake", model: "sample",
    options: { mode: "workspace-write" }, systemPrompt: "personal",
  }));
  const mock = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    agents: { ref: (id) => handles.find((h) => h.id === id) },
    workspaces: { ref: () => ({ agents: { create: async (opts) => {
      const h = {
        id: opts.agentId, opts, rows: [], sends: [], waits: [],
        archive: async () => { h.archived = true; },
        send: async (text, input) => {
          assert.equal(input.activeTurnBehavior, "queue");
          h.sends.push({ text, id: input.messageId });
        },
        waitForFinish: () => new Promise((resolve) => h.waits.push(resolve)),
        timeline: { refetch: async () => ({ entries: h.rows }) },
        reply(turnId, text, id = h.sends.at(-1)?.id ?? opts.clientMessageId) {
          h.rows.push({ turnId, seqEnd: h.rows.length + 1, item: { type: "user_message", clientMessageId: id } });
          h.rows.push({ turnId, seqEnd: h.rows.length + 1, item: { type: "assistant_message", text } });
        },
        hook: (turnId, outcome = { kind: "completed" }) => o.captureAgentTurn(mock, h.id, turnId, outcome),
      };
      handles.push(h);
      await mock.onCreate?.(h);
      return h;
    } } }) },
  };
  const { id: roomId, members } = await o.createRoom(mock, {
    workspaceId: "ws", profileIds: profiles.slice(0, count).map((p) => p.id),
  });
  const get = () => store.getRoom(roomId);
  const ready = async (index = 0) => until(() => handles[index]?.waits.length && handles[index]);
  const member = (i = 0) => ({ roomId, memberId: members[i].id });
  const send = (text, targetMemberIds) => o.sendUserMessage(mock, { roomId, text, targetMemberIds });
  const advance = () => o.advanceRound(mock, { roomId });
  const toggle = (active, i = 0) => o.toggleMember({ ...member(i), active });
  return { o, mock, store, handles, member, roomId, file, get, ready, send, advance, toggle };
}

test("parallel independent first turns, serialized follow-ups and frozen transcript boundaries", async (t) => {
  const { mock, handles, send, get, ready } = await setup(t, 2);
  const gate = Promise.withResolvers();
  mock.onCreate = () => gate.promise;
  await Promise.all([send("first"), send("second")]);
  await until(() => handles.length === 2);
  const room = await get();
  assert.deepEqual(room.deliveries.map((d) => d.status), ["running", "running", "queued", "queued"]);
  for (const h of handles) {
    assert.match(h.opts.prompt, /first/);
    assert.doesNotMatch(h.opts.prompt, /second/);
    assert.equal(h.opts.config.systemPrompt, "personal");
    assert.equal(h.opts.config.options.mode, "workspace-write");
  }
  gate.resolve();
  const a = await ready(0);
  const b = await ready(1);
  a.reply("a", "a1");
  await Promise.all([a.hook("a"), a.hook("a")]);
  await until(() => a.sends.length);
  assert.equal(b.sends.length, 0);
  b.reply("b", "b1");
  await b.hook("b");
  await until(() => b.sends.length);
  assert.equal(handles.length, 2);
  assert.deepEqual(handles.map((h) => h.sends[0].text), ["second", "second"]);
  const after = await get();
  assert.deepEqual(after.messages.map((m) => m.text), ["first", "second", "a1", "b1"]);
  assert.equal(after.messages[2].deliveryId, after.deliveries[0].id);
  assert.equal(after.deliveries[0].replyMessageId, after.messages[2].id);
  assert.deepEqual(after.deliveries[2].messageIds, [after.messages[1].id]);
});

test("all paused blocks send and advance, resuming or joining catches up verbatim", async (t) => {
  const { o, mock, roomId, toggle, send, advance, handles, get, ready, member } = await setup(t, 2);
  await toggle(false);
  await toggle(false, 1);
  await assert.rejects(send("ignored"));
  assert.equal((await advance()).dispatchedCount, 0);
  assert.equal((await get()).messages.length, 0);
  await toggle(true, 1);
  await assert.rejects(send("blocked", [member().memberId]));
  await send("original");
  const b = await ready();
  b.reply("one", "response");
  await b.hook("one");
  await toggle(true);
  await o.addMembers(mock, { roomId, profileIds: ["C"] });
  assert.equal((await advance()).dispatchedCount, 2);
  await ready(2);
  for (const h of handles.slice(1)) assert.match(h.opts.prompt, /original[\s\S]*response/);
  assert.equal(b.sends.length, 0);
});

test("delayed hook reads older exact turn, ignores unrelated and null hooks", async (t) => {
  const { send, get, ready, o } = await setup(t);
  await send("prompt");
  const h = await ready();
  h.reply("room", "correct");
  h.reply("other", "outside", "unrelated");
  h.timeline.refetch = async ({ direction }) => direction === "tail"
    ? { entries: h.rows.slice(2), hasOlder: true, startCursor: { epoch: "a", seq: 3 } }
    : { entries: h.rows.slice(0, 2) };
  await o.handleTurnBefore(h.id, "other");
  await h.hook("other");
  await h.hook(null);
  assert.equal((await get()).messages.length, 1);
  await h.hook("room");
  await h.hook("other");
  assert.deepEqual((await get()).messages.map((m) => m.text), ["prompt", "correct"]);
});

test("early failed hook blocks partial fallback and retry resends exact original prompt", async (t) => {
  const { send, get, ready, mock, o, member } = await setup(t);
  mock.onCreate = async (h) => {
    h.reply("failed", "fragment");
    await h.hook("failed", { kind: "failed", error: { message: "failed" } });
  };
  await send("retry me");
  const h = await ready();
  h.waits[0]({ status: "idle" });
  await until(async () => (await get()).members[0].status === "error");
  await delay(650);
  const room = await get();
  assert.equal(room.messages.length, 1);
  assert.deepEqual(room.members[0].seenMessageIds, []);
  await o.retryMember(mock, member());
  await until(() => h.sends.length);
  assert.equal(h.sends[0].text, h.opts.prompt);
  await h.hook("failed");
  assert.equal((await get()).messages.length, 1);
  h.reply("retried", "success");
  await h.hook("retried");
  assert.equal((await get()).messages.at(-1).text, "success");
});

for (const status of ["timeout", "permission", "error", "idle"]) {
  test("waitForFinish " + status + " respects completion status and delivery identity", async (t) => {
    const { send, ready, get } = await setup(t);
    await send("prompt");
    const h = await ready();
    h.reply("turn", "answer");
    h.waits[0]({ status, error: status === "error" ? "no" : null });
    await until(async () => (await get()).members[0].status === status);
    assert.equal((await get()).messages.length, status === "idle" ? 2 : 1);
    await h.hook("turn");
    assert.equal((await get()).messages.length, ["idle", "permission"].includes(status) ? 2 : 1);
  });
}

test("removal during spawn archives orphan, removal during timeline read blocks late append", async (t) => {
  const { mock, handles, send, get, o, member, ready } = await setup(t, 2);
  const gate = Promise.withResolvers();
  mock.onCreate = (h) => h === handles[0] && gate.promise;
  await send("begin");
  const b = await ready(1);
  await o.removeMember(mock, member());
  gate.resolve();
  await until(() => handles[0].archived);
  const read = Promise.withResolvers();
  const started = Promise.withResolvers();
  b.reply("turn", "late");
  b.timeline.refetch = () => { started.resolve(); return read.promise; };
  const hook = b.hook("turn");
  await started.promise;
  await assert.rejects(o.removeMember(mock, { ...member(1), archiveAgent: false }), /投递/);
  await o.removeMember(mock, { ...member(1), expectedAgentId: b.id });
  read.resolve({ entries: b.rows });
  await hook;
  assert.equal(b.archived, true);
  assert.equal((await get()).messages.length, 1);
});

test("recreation uses only its cutoff, pause drops queued work, resume catches up", async (t) => {
  const { send, get, ready, handles, toggle, mock, advance } = await setup(t);
  await send("first");
  const old = await ready();
  old.reply("1", "original");
  await old.hook("1");
  old.send = async () => { throw new Error("Agent archived"); };
  const gate = Promise.withResolvers();
  mock.onCreate = () => gate.promise;
  await send("second");
  await until(() => handles.length === 2);
  await send("third");
  await toggle(false);
  gate.resolve();
  const fresh = await ready(1);
  assert.match(fresh.opts.prompt, /first[\s\S]*original[\s\S]*second/);
  assert.doesNotMatch(fresh.opts.prompt, /third/);
  fresh.reply("2", "new");
  await fresh.hook("2");
  const room = await get();
  assert.ok(!room.members[0].seenMessageIds.includes(room.messages[3].id));
  assert.equal(fresh.sends.length, 0);
  await toggle(true);
  await advance();
  await until(() => fresh.sends.length);
  assert.equal(fresh.sends[0].text, "third");
});

test("restart watches existing delivery without replaying it", async (t) => {
  const { o, send, ready, mock, file, roomId } = await setup(t);
  await send("prompt");
  const h = await ready();
  o.dispose();
  const store = new RoundtableStore(file);
  const next = new RoundtableOrchestrator(store);
  t.after(async () => { next.dispose(); await store.close(); });
  await Promise.all([next.recover(mock), next.recover(mock)]);
  await until(() => h.waits.length === 2);
  h.reply(null, "recovered");
  h.waits[1]({ status: "idle" });
  await until(async () => (await store.getRoom(roomId)).messages.length === 2);
  assert.equal(h.sends.length, 0);
});

test("stale removal is rejected, detach preserves the agent and archive failure reports a warning", async (t) => {
  const { o, send, mock, member, ready, get } = await setup(t, 2);
  await send("hello");
  const a = await ready();
  const b = await ready(1);
  a.reply("1", "one");
  await a.hook("1");
  await assert.rejects(o.removeMember(mock, { ...member(), expectedAgentId: null }), /会话已变化/);
  await o.removeMember(mock, { ...member(), archiveAgent: false, expectedAgentId: a.id });
  assert.equal(a.archived, undefined);
  a.reply("2", "private", "unrelated");
  await a.hook("2");
  b.archive = async () => { throw new Error("unavailable"); };
  const log = t.mock.method(console, "warn", () => {});
  let warning;
  await o.removeMember(mock, member(1), (value) => { warning = value; });
  assert.match(warning, /unavailable/);
  assert.equal(log.mock.callCount(), 1);
  assert.equal((await get()).members.length, 0);
  assert.equal((await get()).messages.length, 2);
});

test("null hook and stale idle result never capture active output", async (t) => {
  const { send, ready, get } = await setup(t);
  await send("hello");
  const h = await ready();
  h.reply(null, "fragment");
  h.timeline.refetch = async () => ({ entries: h.rows, agent: { status: "running" } });
  await h.hook(null);
  h.waits[0]({ status: "idle" });
  await delay(680);
  assert.equal((await get()).messages.length, 1);
  assert.equal((await get()).members[0].status, "running");
});

test("disconnected creation uses confirmed reserved agent instead of duplicating", async (t) => {
  const { send, ready, get, mock, handles } = await setup(t);
  mock.onCreate = async (h) => {
    h.refresh = async () => ({ agent: { metadata: h.opts.metadata } });
    throw new Error("connection closed");
  };
  await send("first");
  const h = await ready();
  h.reply("one", "answer");
  await h.hook("one");
  await send("second");
  await until(() => h.sends.length);
  assert.equal((await get()).members[0].agentId, h.id);
  assert.equal(handles.length, 1);
});
