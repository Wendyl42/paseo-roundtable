const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { QueryClient } = require("@tanstack/react-query");
const api = require("../shared/contracts.ts");
const { default: contribute } = require("../index.server.ts");
const { getReplyContext } = require("../server/reply-context.ts");
const { setRoomCache } = require("../client/room-cache.ts");

function install(home, paseo) {
  const handlers = new Map();
  const hooks = new Map();
  const old = process.env.PASEO_HOME;
  // Set home only for construction. Avoid using any configured daemon paths.
  process.env.PASEO_HOME = home;
  let stop;
  try {
    stop = contribute({
      handle(contract, handler) { handlers.set(contract, handler); },
      addHook(name, handler) {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    });
  } finally {
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
  }
  const json = (data) => JSON.parse(JSON.stringify(data));
  return {
    stop, hooks,
    async rpc(contract, input) {
      const result = await handlers.get(contract)(contract.input.parse(json(input)), { paseo });
      return contract.output.parse(json(result));
    },
    async subscribe(contract, input, events) {
      const signal = new AbortController().signal;
      return handlers.get(contract)(contract.input.parse(input), {
        signal, paseo, push: async (event) => { events.push(contract.event.parse(json(event))); },
      });
    },
  };
}

test("room RPCs, subscriptions, lifecycle and exact context across restarts", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "rt-integration-"));
  const inputs = [];
  const agent = {
    id: "", rows: [],
    send: async (prompt, options) => inputs.push({ prompt, id: options.messageId }),
    timeline: { refetch: async () => ({ entries: agent.rows, hasOlder: false }) },
    waitForFinish: () => new Promise(() => {}),
    archive: async () => { agent.archived = true; },
  };
  const profile = { id: "profile", provider: "mock", model: "m", name: "甲",
    systemPrompt: "not-broadcast", options: { sandbox_mode: "workspace-write" } };
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: [profile] } }) },
    workspaces: { ref: () => ({ agents: { create: async (options) => {
      assert.deepEqual(options.config.options, profile.options);
      assert.equal(options.config.systemPrompt, profile.systemPrompt);
      agent.id = options.agentId;
      inputs.push({ prompt: options.prompt, id: options.clientMessageId });
      return agent;
    } } }) },
    agents: { ref: (id) => { assert.equal(id, agent.id); return agent; } },
  };
  let plugin = install(home, paseo);
  t.after(async () => { await plugin.stop(); await fs.rm(home, { recursive: true, force: true }); });
  const rpc = (contract, input) => plugin.rpc(contract, input);
  const ws = { workspaceId: "test" };
  const list = [], events = [], elsewhere = [];
  const unsubList = await plugin.subscribe(api.roomListSubscription, ws, list);
  const unsubOther = await plugin.subscribe(api.roomListSubscription, { workspaceId: "other" }, elsewhere);
  const { room: initial } = await rpc(api.createRoomRpc, { ...ws, profileIds: [profile.id] });
  const id = { roomId: initial.id };
  const member = { ...id, memberId: initial.members[0].id };
  const unsub = await plugin.subscribe(api.roomEventsSubscription, id, events);
  const read = async () => (await rpc(api.getRoomRpc, id)).room;

  async function round(text, reply, index) {
    await rpc(api.sendRoomMessageRpc, { ...id, text });
    for (let i = 0; !inputs[index] || !(await read()).members[0].agentId; i++) {
      if (i > 200) assert.fail("dispatch timeout");
      await delay(5);
    }
    const turnId = "turn" + index;
    const event = { agent, turnId };
    agent.rows.push({ turnId, seqEnd: index * 3 + 1,
      item: { type: "user_message", clientMessageId: inputs[index].id, text: inputs[index].prompt } });
    await plugin.hooks.get("agent.turn.before")(event, { paseo });
    agent.rows.push(
      { turnId, seqEnd: index * 3 + 2, item: { type: "reasoning", text: "internal" } },
      { turnId, seqEnd: index * 3 + 3, item: { type: "assistant_message", text: reply } },
    );
    await plugin.hooks.get("agent.turn.after")({ ...event, outcome: { kind: "completed" } }, { paseo });
    return read();
  }
  const first = await round("第一句", "回答一", 0);
  const second = await round("第二句", "回答二", 1);
  const [u1, a1, u2, a2] = second.messages;
  assert.equal(first.messages.length, 2);
  assert.deepEqual(second.messages.map(m => m.text), ["第一句", "回答一", "第二句", "回答二"]);
  const get = async (m) => (await rpc(api.getReplyContextRpc, { ...id, messageId: m.id })).context;
  assert.equal(await get(u1), null);
  assert.deepEqual(await get(a1), {
    prompt: inputs[0].prompt, messageIds: [u1.id], previousIds: [], legacyCount: 0,
  });
  const expected = {
    prompt: "第二句", messageIds: [u2.id], previousIds: [u1.id, a1.id], legacyCount: 0,
  };
  assert.deepEqual(await get(a2), expected);
  assert(list.length > 1 && events.length > 1);
  assert(list.every(item => JSON.stringify(item) === JSON.stringify(id)));
  assert.equal(elsewhere.length, 0);
  assert.doesNotMatch(JSON.stringify([list, events, initial, second]), /not-broadcast|workspace-write|deliveries|internal/);
  const summary = (await rpc(api.listRoomsRpc, ws)).rooms[0];
  assert.equal(summary.preview, "回答二");
  assert.equal(summary.messageCount, 4);
  const cache = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  setRoomCache(cache, second);
  setRoomCache(cache, first);
  assert.equal(cache.getQueryData(["roundtable", "room", id.roomId]).room.messages.length, 4);
  cache.clear();
  await rpc(api.toggleMemberRpc, { ...member, active: false });
  unsub(); unsubList(); unsubOther();
  await plugin.stop();
  plugin = install(home, paseo);
  assert.equal((await read()).members[0].active, false);
  assert.equal((await rpc(api.advanceRoundRpc, id)).dispatchedCount, 0);
  await assert.rejects(() => rpc(api.sendRoomMessageRpc, { ...id, text: "全员暂停" }));
  assert.deepEqual(await get(a2), expected);
  const { markdown } = await rpc(api.exportRoomMarkdownRpc, { ...id, saveToVault: false });
  assert.match(markdown, /回答二/);
  assert.doesNotMatch(markdown, /全员暂停|not-broadcast|internal|默认纯聊天/);
  await rpc(api.removeMemberRpc, { ...member, expectedAgentId: agent.id, archiveAgent: false });
  assert.equal(agent.archived, undefined);
  assert.equal((await read()).members.length, 0);
  assert.deepEqual(await get(a2), expected);
  await plugin.hooks.get("agent.turn.after")({ agent, turnId: "outside", outcome: { kind: "completed" } }, { paseo });
  assert.equal((await read()).messages.length, 4);
});

test("legacy input is marked, no invented prompts or cross-session history", () => {
  const author = { kind: "member", memberId: "m", agentId: "current" };
  const old = { id: "old", author };
  const answer = { id: "answer", author, deliveryId: "d" };
  const room = {
    messages: [old, { id: "omitted" }, { id: "q" }, answer],
    deliveries: [
      { id: "other", status: "completed", memberId: "m", agentId: "other", messageIds: ["omitted"] },
      { id: "failed", status: "failed", memberId: "m", agentId: "current",
        legacyMessageIds: ["old"], messageIds: ["omitted"] },
      { id: "d", status: "completed", memberId: "m", agentId: "current", prompt: "actual",
        messageIds: ["q"], replyMessageId: "answer" },
    ],
  };
  assert.equal(getReplyContext(room, old.id), null);
  assert.deepEqual(getReplyContext(room, answer.id), {
    previousIds: ["old"], legacyCount: 1, messageIds: ["q"], prompt: "actual",
  });
  answer.author = { ...author, memberId: "m2" };
  assert.equal(getReplyContext(room, answer.id), null);
});
