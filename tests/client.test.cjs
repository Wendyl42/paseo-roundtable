// Exercise the real TSX functions with a small host stub. No DOM, provider or running daemon.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const ts = require("typescript");

const dark = {
  colors: {
    surface0: "#101212", surface1: "#1d1e20", surface2: "#292b2c",
    foreground: "#ededed", foregroundMuted: "#bac1c5", border: "#434548",
    accent: "#94d9bc", accentForeground: "#0b211b", statusDanger: "#ff9c90",
    statusSuccess: "#9ee9c0", statusWarning: "#edd087",
  },
  fontSize: { base: 15, sm: 13, lg: 17, content: 16 },
};

const host = {
  View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView",
  TextInput: "TextInput", FlatList: "FlatList", Markdown: "Markdown", Icon: "Icon",
  Modal: Object.assign(() => null, { Content: "Content" }),
  Platform: { OS: "ios" }, useToast: () => ({}), useRpc: () => () => {},
};

// Hook values persist between explicit renders. These are interaction and prop
// checks, not a native layout engine or a replacement for device verification.
function renderModule(name, values = {}) {
  const slots = [];
  let cursor = 0;
  const overrides = {
    react: {
      memo: fn => fn, useCallback: fn => fn, useMemo: fn => fn(),
      useRef(initial) { return slots[cursor++] ??= { current: initial }; },
      useState(initial) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = initial;
        return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
      },
    },
    "react-native": host,
    "@getpaseo/plugin/client/ui": host,
    "@getpaseo/plugin/client": host,
    "@tanstack/react-query": {
      useQuery: () => ({ data: { context: values.context } }),
      useQueryClient: () => ({ getQueryData: () => ({ room: values.room }) }),
    },
  };
  function load(file) {
    const local = createRequire(file);
    const body = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file, compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    const result = {};
    compileFunction(body, ["exports", "require"], { filename: file })(result, id => {
      if (id === "./conversation-controls") return load(path.join(path.dirname(file), id + ".tsx"));
      return overrides[id] ?? local(id);
    });
    return result;
  }
  const components = load(path.resolve(__dirname, "../client", name + ".tsx"));
  return (component, props) => {
    cursor = 0;
    const nodes = [];
    function visit(el) {
      if (Array.isArray(el)) return el.forEach(visit);
      if (el == null || typeof el === "boolean") return;
      if (typeof el !== "object") { nodes.push({ type: "literal", text: String(el) }); return; }
      nodes.push(el);
      if (typeof el.type === "function" && el.type !== host.Modal) visit(el.type(el.props));
      else visit(el.props.children);
    }
    visit(components[component]({ theme: dark, compact: true, ...props }));
    return {
      find: type => nodes.find(n => n.type === type)?.props,
      label: name => nodes.find(n => n.props?.accessibilityLabel === name)?.props,
      text: nodes.filter(n => n.type === "literal").map(n => n.text).join(" "),
      tabs: nodes.filter(n => n.props?.accessibilityRole === "tab").map(n => n.props),
    };
  };
}

test("compact dark composer respects persistent pause and preserves a failed draft", () => {
  const render = renderModule("conversation-composer");
  let submit, sent = 0;
  const compose = active => render("ConversationComposer", {
    members: [{ id: "m", name: "Test", active, status: "idle" }],
    busy: false, sending: false, empty: false,
    onSend(text, success) { sent++; submit = success; assert.equal(text, "hello"); },
  });
  compose(false).find("TextInput").onChangeText(" hello ");
  const paused = compose(false);
  assert.equal(paused.label("发送").disabled, true);
  assert.equal(paused.label("再聊一轮").disabled, true);
  assert.equal(paused.label("Test 参与回复")["aria-checked"], false);
  const key = { nativeEvent: { key: "Enter", metaKey: true } };
  paused.find("TextInput").onKeyPress(key);
  assert.equal(sent, 0);
  const enabled = compose(true);
  assert.equal(enabled.label("Test 参与回复")["aria-checked"], true);
  assert.equal(enabled.find("TextInput").style.color, dark.colors.foreground);
  enabled.find("TextInput").onKeyPress(key);
  assert.equal(sent, 1);
  assert.equal(compose(true).find("TextInput").value, " hello ");
  compose(true).find("TextInput").onChangeText("another draft");
  submit();
  assert.equal(compose(true).find("TextInput").value, "another draft");
});

test("reply inspector shows new IDs, previous IDs and exact input, with explicit legacy state", () => {
  const data = {
    room: { messages: [{ id: "old" }, { id: "new" },
      { id: "reply", createdAt: "2026-12-13T00:00:00Z", author: { kind: "member", name: "甲" } }] },
    context: { prompt: "exact input", messageIds: ["new"], previousIds: ["old"], legacyCount: 1 },
  };
  const render = renderModule("reply-context", data);
  const show = () => render("ReplyContextModal", { roomId: "room", messageId: "reply" });
  assert.deepEqual(show().find("FlatList").data, ["new"]);
  show().tabs[1].onPress();
  assert.deepEqual(show().find("FlatList").data, ["old"]);
  assert.match(show().text, /旧版已读标记/);
  show().tabs[2].onPress();
  assert.match(show().text, /exact input/);
  data.context = null;
  assert.match(show().text, /未记录本轮上下文/);
});

test("reading older messages pauses following until the reader jumps to latest", () => {
  const render = renderModule("conversation-stream");
  const stream = () => render("ConversationStream", { messages: [] });
  const list = stream().find("FlatList");
  let jumps = 0;
  list.ref.current = { scrollToEnd() { jumps++; } };
  const scroll = y => list.onScroll({ nativeEvent: {
    contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 300 },
  } });
  scroll(600);
  scroll(140);
  list.onContentSizeChange();
  assert.equal(jumps, 0);
  stream().label("回到最新").onPress();
  assert.equal(jumps, 1);
  assert.equal(stream().label("回到最新"), undefined);
});
