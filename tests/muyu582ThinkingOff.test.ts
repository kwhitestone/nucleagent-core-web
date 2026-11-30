import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import { JSDOM } from "jsdom";
import { initializeRuntimeFixture } from "./fixtures/runtimeConfig.ts";

// MUYU-582 ← MUYU-578 off contract (off-allenv/FRONTEND-HANDOFF.md): the user approved 关闭思考 / 快速（低） / 深度思考（高）.
// Core lists off first; today it is enabled:false/unverified with a reason, so it is shown disabled with that reason.
// off is only ever sent as profileId:"off" + modelSelection{responses, off, live capabilityRevision}; never alone,
// never as low/minimal/omitted. A saved tier that cannot run says so (no silent fallback); nothing is PUT by itself.
const MODEL = "deepseek-v4-1-flash-261017";
const offReason = "该模型此档的原生参数未核实（渠道未声明，也没有实测记录）";
const OFF_DISABLED = { id: "off", displayName: "关闭思考", enabled: false, status: "unverified", reasonCode: "thinking_off_unverified", reason: offReason, params: { reasoningEffort: "none" } };
const OFF_ENABLED = { id: "off", displayName: "关闭思考", enabled: true, status: "supported", params: { reasoningEffort: "none", callProtocol: "responses", thinkingLevel: "off" } };
const QUICK = { id: "quick", displayName: "快速（低）", enabled: true, status: "supported", params: { reasoningEffort: "low" } };
const THINKING = { id: "thinking", displayName: "深度思考（高）", enabled: true, status: "supported", params: { reasoningEffort: "high" } };
// TEST: thinking itself is unverified there (not DEV's supported).
const THINKING_TEST = { ...THINKING, enabled: false, status: "unverified", reason: "该模型此档的原生参数未核实：测试环境未实测" };
const declaration = (revision: number, off = "supported") => ({ model: MODEL, capability_revision: revision, protocols: {
  responses: { selectable: true, thinking_levels: { off: { status: off }, low: { status: "supported" }, high: { status: "supported" } } } } });

let vite: ViteDevServer;
let dom: JSDOM;
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let app: typeof import("../src/chat-react/ChatApp.tsx");
let Profile: typeof import("../src/chat-react/ProfileControls.tsx").default;
let sel: typeof import("../src/chat-react/modelSelection.ts");
let zh: Record<string, string>;
let SESSION_CHANGE_EVENT: string;
let disposeRuntime: () => void;
let disposeCatalog: () => void;
let adapter: { onNew(message: unknown): Promise<void> };
let profilePanel: { name?: string; stale?: boolean; page: { props: { rows: { id: string }[]; selected: string; stale?: string } } } | undefined;
let rows: unknown[] = [];
let capability: unknown;
let preference = { profileId: "", effort: "" };
let session = 1;
let sent: unknown[] = [];
let puts = 0;
let capabilityReads: number[] = [];
let failNext: unknown[] = [];

before(async () => {
  dom = new JSDOM("<div id='root'></div>", { url: "https://test.example/" });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, MutationObserver: dom.window.MutationObserver,
    offFixture: { capture: (value: typeof adapter) => { adapter = value; } } });
  vite = await createServer({ appType: "custom", optimizeDeps: { noDiscovery: true, entries: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, plugins: [{
      name: "off-boundaries", enforce: "pre",
      transform(code, id) { if (id.endsWith("/ChatApp.tsx")) return code.replaceAll('"@assistant-ui/react"', '"off-runtime"'); },
      resolveId(source, importer) {
        if (!importer?.endsWith("/ChatApp.tsx")) return;
        if (source === "off-runtime") return "\0off-runtime";
        if (source === "./useCoreConversation") return "\0off-core";
      },
      load(id) {
        if (id === "\0off-runtime") return `export * from "@assistant-ui/react";
          export function useExternalStoreRuntime(adapter) { globalThis.offFixture.capture(adapter); return {}; }`;
        // The real follow-up path: turn() through the composer's wrap (409 re-read / 422 handling).
        if (id === "\0off-core") return `import { createConversationState } from "/src/addons/conversation/task-conversation/core/index.ts";
          export function useCoreConversation(id, report, turn, model, wrap) { return id ? { state: createConversationState(id), controller: {
            authoritativeReady: { value: true }, stop: async () => {}, loadOlder: async () => {},
            send: async () => { await wrap((fields) => globalThis.offFixture.post(fields), turn()); } } } : null; }`;
      },
    }] });
  await initializeRuntimeFixture(vite);
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  const runtime = await vite.ssrLoadModule("/src/contracts/platform-runtime.ts");
  SESSION_CHANGE_EVENT = runtime.SESSION_CHANGE_EVENT;
  (globalThis as unknown as { offFixture: { post(fields: unknown): Promise<void> } }).offFixture.post = async (fields) => {
    sent.push(JSON.parse(JSON.stringify(fields)));
    const failure = failNext.shift();
    if (failure) throw failure;
  };
  disposeRuntime = runtime.registerPlatformRuntime({ getAccessToken: () => "fixture", getSessionVersion: () => session, http: {
    get: async (url: string) => {
      if (url.endsWith("model-preferences")) return { data: { code: 0, data: { ...preference } } };
      if (url.endsWith("model-profiles")) return { data: { code: 0, data: rows } };
      if (url.endsWith("provider/models")) { capabilityReads.push(session); return { data: { data: [{ providerId: 1, model: MODEL, modelCapability: capability }] } }; }
      return { data: { data: url.endsWith("execution-backends") ? [{ id: "codex", default: true }]
        : /\/conversation\/9$/.test(url) ? { id: "9", providerId: 1, model: MODEL, executionBackend: "codex" } : [] } };
    },
    put: async () => { puts++; return { data: { data: {} } }; },
  } });
  const catalog = await vite.ssrLoadModule("/src/contracts/model-catalog.ts");
  disposeCatalog = catalog.registerModelCatalog({
    listProviders: async () => [{ id: 1, name: "fixture", isActive: true, config: { models: [MODEL] } }],
    listTypedModels: async (type: string) => type === "chat" ? [{ providerId: 1, model: MODEL, type, capabilities: [] }] : [],
    fetchVisibleModels: async () => [],
  });
  app = await vite.ssrLoadModule("/src/chat-react/ChatApp.tsx") as typeof app;
  Profile = (await vite.ssrLoadModule("/src/chat-react/ProfileControls.tsx")).default;
  sel = await vite.ssrLoadModule("/src/chat-react/modelSelection.ts") as typeof sel;
  zh = (await vite.ssrLoadModule("/src/chat-react/islandStringsZh.ts")).ZH_STRINGS as Record<string, string>;
});
after(async () => { disposeCatalog?.(); disposeRuntime?.(); await vite?.close(); dom?.window.close(); delete (globalThis as Record<string, unknown>).offFixture; });

const t = (key: string) => zh[key.replace(/^chatReact\./, "")] ?? key;

async function picker(list: unknown[], selected = "") {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const picked: string[] = [];
  const page = React.createElement(Profile, { t, rows: list as never, selected, saving: false, rolledBack: false, error: false, onChange: (id: string) => picked.push(id), onRetry: () => {} });
  await React.act(async () => root.render(React.createElement(app.ModelControls as never, { t, defaultOpen: true, profile: { page } })));
  const radios = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=mc-profile-page] [role=menuitemradio]")];
  return { radios, picked, names: radios.map((r) => r.querySelector(".mc-menu-text")!.textContent), why: radios.map((r) => r.querySelector("[data-testid=mc-preset-reason]")?.textContent ?? ""),
    close: () => React.act(async () => root.unmount()) };
}

test("three tiers in Core's order; off disabled says Core's reason and cannot be picked", async () => {
  const v = await picker([OFF_DISABLED, QUICK, THINKING]);
  try {
    assert.deepEqual(v.names, ["关闭思考", "快速（低）", "深度思考（高）"]);
    assert.deepEqual(v.radios.map((r) => r.disabled), [true, false, false]);
    assert.deepEqual(v.why, [offReason, "", ""]);
    await React.act(async () => v.radios[0]!.click());
    assert.deepEqual(v.picked, []);
  } finally { await v.close(); }
});

test("TEST facts: thinking unverified is disabled with its reason (not DEV's state); an enabled off is pickable", async () => {
  const v = await picker([OFF_ENABLED, QUICK, THINKING_TEST]);
  try {
    assert.deepEqual(v.names, ["关闭思考", "快速（低）", "深度思考（高）"], "off label carries no level suffix");
    assert.deepEqual(v.radios.map((r) => r.disabled), [false, false, true]);
    assert.equal(v.why[2], THINKING_TEST.reason);
    await React.act(async () => v.radios[0]!.click());
    assert.deepEqual(v.picked, ["off"]);
  } finally { await v.close(); }
});

test("presetFields: off goes out only as profileId + modelSelection with the live revision; otherwise nothing", () => {
  const live = sel.capabilityView(declaration(5), "codex", { model: MODEL });
  assert.deepEqual(sel.presetFields(live, OFF_ENABLED.params, { profileId: "off" }),
    { fields: { profileId: "off", modelSelection: { callProtocol: "responses", thinkingLevel: "off", capabilityRevision: 5 } }, stale: false });
  assert.deepEqual(sel.presetFields(sel.capabilityView(declaration(6), "codex", { model: MODEL }), OFF_ENABLED.params, { profileId: "off" }).fields,
    { profileId: "off", modelSelection: { callProtocol: "responses", thinkingLevel: "off", capabilityRevision: 6 } });
  // Core enables off only together with callProtocol + thinkingLevel:off (model_profile.go), and a disabled row is never
  // the selected profile (useModelPreference), so these are the only off params that reach presetFields.
  for (const view of [sel.capabilityView(declaration(5, "unverified"), "codex", { model: MODEL }), sel.capabilityView(undefined, "codex")]) {
    assert.deepEqual(sel.presetFields(view, OFF_ENABLED.params, { profileId: "off" }), { fields: "", stale: true }, "never profileId:off alone, never low/minimal/omitted as off");
  }
  // quick/thinking keep today's fields.
  assert.deepEqual(sel.presetFields(live, QUICK.params, { profileId: "quick" }), { fields: { profileId: "quick" }, stale: false });
});

async function mount(conversationId: string | undefined = "9", create: (payload: Record<string, unknown>) => Promise<unknown> = async () => ({ id: "9" })) {
  sent = []; puts = 0; capabilityReads = []; failNext = []; profilePanel = undefined;
  function Harness() {
    const tree = app.ChatApp({ conversationId: conversationId || undefined, t, strings: zh as never, navigate: () => {}, create: create as never, composerOnly: !conversationId, ...(!conversationId ? { initialModel: { providerId: 1, model: MODEL } } : {}) });
    (function find(node: unknown): void {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(find); return; }
      const props = (node as { props?: Record<string, unknown> }).props;
      if (props?.settings && props.placeholder !== undefined) profilePanel = props.profile as typeof profilePanel;
      find(props?.children);
    })(tree);
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  await React.act(async () => root.render(React.createElement(Harness)));
  await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const message = { content: [{ type: "text", text: "你好" }], attachments: [] };
  return { send: () => React.act(async () => { await adapter.onNew(message); }), rerender: () => React.act(async () => root.render(React.createElement(Harness))),
    close: () => React.act(async () => root.unmount()) };
}

test("saved off while Core disables it: shown checked with a visible notice, sends no off field, no PUT", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_DISABLED, QUICK, THINKING]; capability = declaration(5, "unverified"); preference = { profileId: "off", effort: "" };
  const v = await mount();
  try {
    assert.equal(profilePanel?.name, "关闭思考", "the pill names the saved choice");
    assert.equal(profilePanel?.stale, true, "not silently replaced: the pill warns");
    assert.equal(profilePanel?.page.props.stale, "关闭思考", "the page says it cannot be used this turn");
    await React.act(async () => { await assert.rejects(adapter.onNew({ content: [{ type: "text", text: "x" }], attachments: [] }), /暂未开放/); });
    assert.equal(profilePanel?.page.props.staleReason ?? profilePanel?.page.props.rows?.find((r: { id: string }) => r.id === "off")?.reason, offReason, "Core's reason stays visible next to the pill");
    assert.deepEqual(sent, [], "blocked with Core's reason: never sent as the default, low/minimal or omitted");
    assert.equal(puts, 0, "the saved preference is not rewritten");
  } finally { await v.close(); }
});

test("legacy saved low/high stays as saved and sends as before (no PUT)", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_DISABLED, QUICK, THINKING]; capability = declaration(5, "unverified");
  for (const [stored, expected] of [[{ profileId: "thinking", effort: "" }, { profileId: "thinking" }], [{ profileId: "", effort: "low" }, ""], [{ profileId: "", effort: "high" }, ""]] as const) {
    preference = { ...stored };
    const v = await mount();
    try {
      await v.send();
      assert.deepEqual(sent, [expected]);
      assert.equal(puts, 0);
      assert.equal(profilePanel?.stale ?? false, false);
    } finally { await v.close(); }
  }
});

test("enabled off sends profileId:off + modelSelection with the live revision; 409 re-reads and resends once with the new revision", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_ENABLED, QUICK, THINKING]; capability = declaration(5); preference = { profileId: "off", effort: "" };
  const v = await mount();
  try {
    assert.equal(profilePanel?.stale ?? false, false);
    capability = declaration(6);
    failNext = [{ status: 409, body: { reason_code: "stale_capability_revision", detail: "能力已更新" } }];
    await v.send();
    assert.deepEqual(sent, [
      { profileId: "off", modelSelection: { callProtocol: "responses", thinkingLevel: "off", capabilityRevision: 5 } },
      { profileId: "off", modelSelection: { callProtocol: "responses", thinkingLevel: "off", capabilityRevision: 6 } },
    ]);
  } finally { await v.close(); }
});

test("422 off unverified/unsupported/ambiguous and 401/403 are not retried and not downgraded", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_ENABLED, QUICK, THINKING]; capability = declaration(5); preference = { profileId: "off", effort: "" };
  const cases: [unknown, RegExp][] = [
    [{ status: 422, body: { reason_code: "thinking_off_unverified", detail: "关闭思考缺少精确模型能力声明", supported_values: [] } }, /关闭思考缺少精确模型能力声明/],
    [{ status: 422, body: { reason_code: "thinking_off_unsupported", detail: "该模型不支持关闭思考", supported_values: ["low", "high"] } }, /该模型不支持关闭思考/],
    [{ status: 422, body: { reason_code: "ambiguous_thinking_parameters", detail: "冲突" } }, /./],
    [Object.assign(new Error("unauthorized"), { status: 401 }), /unauthorized/],
    [Object.assign(new Error("forbidden"), { status: 403 }), /forbidden/],
  ];
  for (const [failure, message] of cases) {
    const v = await mount();
    try {
      failNext = [failure];
      await React.act(async () => { await assert.rejects(adapter.onNew({ content: [{ type: "text", text: "x" }], attachments: [] }), message); });
      assert.equal(sent.length, 1, "sent once, never resent as low/minimal/omitted");
      assert.equal(puts, 0);
    } finally { await v.close(); }
  }
});

test("off is not sent before the live capability is read, and an account switch re-reads it", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_ENABLED, QUICK, THINKING]; capability = declaration(5); preference = { profileId: "off", effort: "" };
  session = 1;
  const v = await mount();
  try {
    assert.deepEqual(capabilityReads, [1]);
    session = 2; capability = declaration(9, "unverified");
    await React.act(async () => window.dispatchEvent(new window.Event(SESSION_CHANGE_EVENT)));
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await v.rerender();
    assert.ok(capabilityReads.includes(2), "the new account's capability is read, not the old account's reused");
    await React.act(async () => { await assert.rejects(adapter.onNew({ content: [{ type: "text", text: "x" }], attachments: [] }), /暂未开放/); });
    assert.deepEqual(sent, [], "the new account's off is unverified: blocked, nothing sent");
    assert.equal(profilePanel?.stale, true);
  } finally { session = 1; await v.close(); }
});

// MUYU-582 implementation-a: the off-ui shortcut is closed. Unknown (not read yet), loading or disabled off blocks the send
// with a clear reason and is never replaced by the default; an embed 409 is not resent automatically (one host intent).
test("saved enabled off before the live capability read lands: blocked with a reason, nothing sent, no default", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_ENABLED, QUICK, THINKING]; capability = declaration(5); preference = { profileId: "off", effort: "" };
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runtime = await vite.ssrLoadModule("/src/contracts/platform-runtime.ts");
  const http = runtime.getPlatformRuntime().http;
  const get = http.get;
  http.get = async (url: string, options?: unknown) => { if (url.endsWith("provider/models")) await gate; return get(url, options); };
  const v = await mount();
  try {
    await React.act(async () => { await assert.rejects(adapter.onNew({ content: [{ type: "text", text: "x" }], attachments: [] }), /暂未开放/); });
    assert.deepEqual(sent, [], "not sent without its live revision, and not sent as the default");
    release();
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await v.rerender();
    await v.send();
    assert.deepEqual(sent, [{ profileId: "off", modelSelection: { callProtocol: "responses", thinkingLevel: "off", capabilityRevision: 5 } }]);
  } finally { http.get = get; release(); await v.close(); }
});

test("embed new chat: a 409 stale revision through the embed create is not resent (one intent); status kept for the seal", async (context) => {
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  rows = [OFF_ENABLED, QUICK, THINKING]; capability = declaration(5); preference = { profileId: "off", effort: "" };
  const { once } = await vite.ssrLoadModule("/src/chat-react/mountComposer.tsx");
  const creates: Array<Record<string, unknown>> = [];
  // The embed adapter's create (mountComposer): Core's 409 passes through `once` before the shared composer sees it.
  const seen: Array<{ status?: number }> = [];
  const v = await mount("", (payload) => (async () => {
    creates.push(payload);
    throw { status: 409, body: { reason_code: "stale_capability_revision", detail: "能力已更新" } };
  })().catch(once).catch((e) => { seen.push(e); throw e; }));
  try {
    await React.act(async () => { await adapter.onNew({ content: [{ type: "text", text: "x" }], attachments: [] }).catch(() => {}); });
    assert.equal(creates.length, 1, "Core rejected before creating; the embed never resends on its own");
    assert.deepEqual(seen.map((e) => e.status), [409], "the channel's run gets a definite 4xx: it seals and hands the text back once");
  } finally { await v.close(); }
});
