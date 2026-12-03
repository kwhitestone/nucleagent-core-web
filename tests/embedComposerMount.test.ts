import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { createServer, type ViteDevServer } from "vite";
import { JSDOM } from "jsdom";
import { initializeRuntimeFixture } from "./fixtures/runtimeConfig.ts";

// MUYU-582 V7 gap 1: `/embed/composer` renders the native Composer (input + one send key) and creates only after commit.
let vite: ViteDevServer;
let React: typeof import("react");
let mountComposer: typeof import("../src/chat-react/mountComposer.tsx").mountComposer;
let response: (url: string) => unknown;
let writes: string[];
let typed: Record<string, Array<Record<string, unknown>>>;
let disposeRuntime: () => void;
let disposeCatalog: () => void;
let providerFailures = 0;
let providerReads = 0;
const t = (key: string) => key;

before(async () => {
  const dom = new JSDOM("", { url: "https://nucleagent-core-web.dev.ndaeweb.com/" });
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.window.localStorage });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout });
  vite = await createServer({ appType: "custom", optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  await initializeRuntimeFixture(vite);
  React = await import("react");
  ({ mountComposer } = await vite.ssrLoadModule("/src/chat-react/mountComposer.tsx") as typeof import("../src/chat-react/mountComposer.tsx"));
  const { registerPlatformRuntime } = await vite.ssrLoadModule("/src/contracts/platform-runtime.ts");
  disposeRuntime = registerPlatformRuntime({ getAccessToken: () => "fixture", getSessionVersion: () => 1, http: {
    get: async (url: string) => ({ data: await response(url) }),
    patch: async (url: string) => { writes.push(url); return { data: {} }; },
    post: async (url: string) => { writes.push(url); throw new Error("unexpected write"); },
  } });
  const { registerModelCatalog } = await vite.ssrLoadModule("/src/contracts/model-catalog.ts");
  disposeCatalog = registerModelCatalog({
    listProviders: async () => { providerReads++; if (providerFailures > 0) { providerFailures--; throw new Error("timeout of 15000ms exceeded"); } return [{ id: 1, name: "provider", isActive: true, config: { models: ["deepseek-v4-1-flash-261017", "doubao-seed-evolving"] } }]; },
    listTypedModels: async (type: string) => typed[type] ?? [],
    fetchVisibleModels: async () => [],
  });
});
after(async () => { disposeCatalog?.(); disposeRuntime?.(); await vite?.close(); });

const DEFAULT = { providerId: 1, model: "deepseek-v4-1-flash-261017", type: "chat", capabilities: [], available: true };
const backend = (url: string) => ({ data: url.endsWith("execution-backends") ? [{ id: "codex", default: true }]
  : url.endsWith("model-selection") ? { executionBackend: "codex", providerId: 1, model: "doubao-seed-evolving", resolved: true }
  : url.endsWith("model-preferences") ? { profileId: "", effort: "" }
  : url.endsWith("model-profiles") ? [] : [] });
const settle = async () => { for (let turn = 0; turn < 6; turn++) await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

type Submission = import("../src/composables/embedComposerProtocol.ts").Submission;
function fakeChannel() {
  const submissions: Submission[] = [];
  const posts: Array<[string, Record<string, unknown>]> = [];
  let release: ((ok: boolean) => void) | undefined;
  let prefill: ((value: string, mode: string) => unknown) | undefined;
  let host: ((kind: string, payload: Record<string, unknown>) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  return {
    viewport: (height: number) => host?.("viewport", { layout: "inline", maxMenuHeight: height }),
    submissions, posts, commit: () => release?.(true), abort: () => release?.(false), prefill: (text: string) => prefill?.(text, "replace"),
    channel: {
      state: { authenticated: true, hostOrigin: "https://agentia.dev.ndaeweb.com", slot: "s1", userId: "7", awaiting: false, chips: [] },
      subscribe: () => () => {},
      onHost: (callback: typeof host) => { host = callback; return () => { host = undefined; }; },
      onPrefill: (callback: typeof prefill) => { prefill = callback; return () => { prefill = undefined; }; },
      post: (type: string, payload: Record<string, unknown>) => void posts.push([type, payload]),
      // Mirrors the real channel: nothing runs until the host commit arrives.
      submit: (submission: Submission) => { submissions.push(submission); return new Promise((resolve, reject) => {
        fail = reject;
        release = (ok) => ok ? submission.run("11111111-2222-4333-8444-555555555555").then(resolve, reject) : reject(new Error("aborted"));
      }); },
      revoke() {},
      onMessage() {},
      hostSend: (payload: Record<string, unknown>) => host?.("viewport", payload),
      fail: (error: Error) => fail?.(error),
    },
  };
}

async function mounted(fake: ReturnType<typeof fakeChannel>, create: (payload: Record<string, unknown>) => Promise<{ id: string }>) {
  writes = [];
  const container = document.createElement("div");
  container.setAttribute("data-embed", "composer");
  document.body.append(container);
  let island: ReturnType<typeof mountComposer> | undefined;
  await React.act(async () => {
    island = mountComposer(container, { channel: fake.channel as never, t, locale: "zh-CN", create: create as never, createGeneration: async () => { throw new Error("no media"); } });
  });
  // The island renders after its lazy strings chunk and catalogue reads; under a cold full run that can take seconds.
  for (let wait = 0; wait < 400 && !(container.querySelector("textarea") && (fake.posts.some(([type]) => type === "model") || container.querySelector("[data-catalog=failed]"))); wait++) await settle();
  await settle();
  return { container, close: async () => { await React.act(async () => island!.unmount()); container.remove(); } };
}

async function type(container: HTMLElement, text: string) {
  const input = container.querySelector("textarea")!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("authenticated embed renders the native composer: input ≥1, send =1, + menu, model menu, no welcome/messages, no autofocus", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    assert.ok(view.container.querySelectorAll("textarea, input:not([type=hidden]):not([type=file])").length >= 1);
    assert.equal(view.container.querySelectorAll('[data-testid="mc-send"]').length, 1);
    assert.ok(view.container.querySelector('button.mc-round[aria-haspopup="menu"]'), "＋ menu");
    assert.ok(view.container.querySelector('[data-testid="mc-model-menu"]'), "model menu");
    assert.equal(view.container.querySelector(".mc-welcome, .mc-viewport"), null, "composer only");
    assert.notEqual(document.activeElement, view.container.querySelector("textarea"), "no autofocus in embed");
    assert.deepEqual(fake.posts.find(([type]) => type === "model")?.[1], { status: "applied", model: { providerId: 1, model: "deepseek-v4-1-flash-261017" } });
  } finally { await view.close(); }
});

for (const saved of ["", "quick", "thinking"]) test(`P2 embed effective preset ${saved || "confirmed empty"} survives draft prefill and remount without PUT`, async () => {
  typed = { chat: [DEFAULT] };
  response = (url) => url.endsWith("model-preferences") ? { data: { profileId: saved, effort: "" } }
    : url.endsWith("model-profiles") ? { data: [{ id: "quick", enabled: true, params: { reasoningEffort: "low" } }, { id: "thinking", enabled: true, params: { reasoningEffort: "high" } }] }
    : backend(url);
  for (let mount = 0; mount < 2; mount++) {
    const created: Array<Record<string, unknown>> = [];
    const fake = fakeChannel();
    const view = await mounted(fake, async payload => { created.push(payload); return { id: "fixture" }; });
    try {
      const label = view.container.querySelector('[data-testid="mc-profile-value"]')?.textContent;
      assert.match(label ?? "", saved === "thinking" ? /深度思考.*高/ : /快速.*低/);
      await React.act(async () => { fake.prefill("isolated preset fixture"); fake.prefill("isolated preset fixture"); });
      assert.equal(view.container.querySelector("textarea")!.value, "isolated preset fixture");
      await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
      await settle();
      await React.act(async () => fake.commit());
      await settle();
      assert.equal(created.length, 1);
      assert.equal(created[0].profileId, saved || "quick");
      assert.deepEqual(writes, []);
    } finally { await view.close(); }
  }
});

test("send posts intent only; the native create runs after commit with clientRequestId; abort creates nothing", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const created: Array<Record<string, unknown>> = [];
  const fake = fakeChannel();
  const view = await mounted(fake, async (payload) => { created.push(payload); return { id: "1627" }; });
  try {
    await type(view.container, "回复OK");
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    assert.equal(fake.submissions.length, 1);
    assert.deepEqual({ ...fake.submissions[0], run: undefined }, { kind: "chat", operation: "conversation", title: "回复OK", counts: { attachments: 0, skills: 0, tools: 0 },
      model: { providerId: 1, model: "deepseek-v4-1-flash-261017" }, run: undefined });
    assert.deepEqual(created, [], "no commit → no conversation");
    fake.commit();
    await settle();
    assert.equal(created.length, 1);
    assert.equal(created[0].clientRequestId, "11111111-2222-4333-8444-555555555555");
    assert.equal(created[0].model, "deepseek-v4-1-flash-261017");
    assert.equal(created[0].providerId, 1);
    assert.equal(created[0].input, "回复OK");
    assert.deepEqual(writes, [], "no preference written");
  } finally { await view.close(); }
  const aborted = fakeChannel();
  const created2: unknown[] = [];
  const second = await mounted(aborted, async (payload) => { created2.push(payload); return { id: "9" }; });
  try {
    await type(second.container, "草稿保留");
    await React.act(async () => second.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    aborted.abort();
    await settle();
    assert.deepEqual(created2, []);
    assert.equal(second.container.querySelector("textarea")!.value, "草稿保留", "draft kept after abort");
  } finally { await second.close(); }
});

test("default model missing from the catalogue: not substituted, send off, model status default_unavailable", async () => {
  typed = { chat: [{ providerId: 1, model: "doubao-seed-evolving", type: "chat", capabilities: [], available: true }] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    await type(view.container, "回复OK");
    assert.equal(view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.disabled, true);
    assert.equal(fake.posts.find(([type]) => type === "model")?.[1].status, "default_unavailable");
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    assert.equal(fake.submissions.length, 0);
  } finally { await view.close(); }
});

test("V12 catalog read fails (timeout): 加载失败可重试, not 无可用模型; no default_unavailable; send off with the reason; auto-retry heals", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  providerFailures = 1;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    const pill = () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!;
    const send = () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!;
    await type(view.container, "回复OK");
    assert.equal(pill().getAttribute("data-catalog"), "failed");
    assert.equal(pill().textContent!.trim(), "模型加载失败，点击重试", "zh strings (mount loads the island chunk)");
    assert.doesNotMatch(pill().textContent!, /无可用模型/);
    assert.equal(pill().disabled, false, "the pill is the retry control");
    assert.equal(send().disabled, true);
    assert.equal(send().title, "模型加载失败，点击重试", "send says why it is off");
    assert.equal(send().getAttribute("aria-description"), "模型加载失败，点击重试", "read out, not only on hover");
    assert.equal(fake.posts.some(([type, p]) => type === "model" && p.status === "default_unavailable"), false, "a failed read is not a missing default");
    // first automatic retry after 1 s heals
    await new Promise((resolve) => setTimeout(resolve, 1100));
    for (let wait = 0; wait < 200 && !fake.posts.some(([type]) => type === "model"); wait++) await settle();
    assert.equal(pill().getAttribute("data-catalog"), "ready");
    assert.deepEqual(fake.posts.find(([type]) => type === "model")?.[1], { status: "applied", model: { providerId: 1, model: "deepseek-v4-1-flash-261017" } });
    assert.equal(send().disabled, false);
  } finally { providerFailures = 0; await view.close(); }
});

test("V13 catalog read succeeds but is empty: pill 无可用模型, send off says 暂无可用的模型，请联系管理员 (title + aria-description)", async () => {
  typed = { chat: [] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    const send = () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!;
    await type(view.container, "回复OK");
    const pill = view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!;
    assert.equal(pill.getAttribute("data-catalog"), "ready");
    assert.match(pill.textContent!, /无可用模型/);
    assert.equal(send().disabled, true);
    assert.equal(send().title, "暂无可用的模型，请联系管理员");
    assert.equal(send().getAttribute("aria-description"), "暂无可用的模型，请联系管理员");
  } finally { await view.close(); }
});

test("V13 typing never re-reads the catalogue or brings back 正在加载模型…", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    const reads = providerReads;
    const pill = () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!;
    for (const text of ["回", "回复", "回复OK"]) { await type(view.container, text); await settle(); assert.equal(pill().getAttribute("data-catalog"), "ready"); }
    assert.equal(providerReads, reads);
  } finally { await view.close(); }
});

test("V12 a click on the failed pill re-reads at once; retries stop on unmount", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  providerFailures = 1;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    const pill = () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!;
    assert.equal(pill().getAttribute("data-catalog"), "failed");
    await React.act(async () => pill().click());
    for (let wait = 0; wait < 200 && !fake.posts.some(([type]) => type === "model"); wait++) await settle();
    assert.equal(pill().getAttribute("data-catalog"), "ready", "healed well before the 1 s automatic retry");
    assert.equal(view.container.querySelector('[data-testid="mc-model-menu"]')!.hasAttribute("hidden"), true, "retry does not open the menu");
  } finally { providerFailures = 0; await view.close(); }
  providerFailures = 5;
  const quiet = fakeChannel();
  const gone = await mounted(quiet, async () => ({ id: "1" }));
  await gone.close();
  const left = providerFailures;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(providerFailures, left, "no read after unmount");
  providerFailures = 0;
});

test("ChatApp and the embed composer share one hook; ChatApp keeps autofocus and its props", () => {
  const app = readFileSync("src/chat-react/ChatApp.tsx", "utf8");
  assert.match(app, /export function useChatComposer\(props: ChatProps\)/);
  assert.match(app, /export function ChatApp\(props: ChatProps\) \{\n  const \{ conversationId \} = props;\n  const \{ [^}]+ \} = useChatComposer\(props\);/);
  assert.match(app, /autoFocus = true/);
  const embed = readFileSync("src/chat-react/mountComposer.tsx", "utf8");
  assert.match(embed, /useChatComposer\(/);
  assert.match(embed, /autoFocus=\{false\}/);
  const view = readFileSync("src/addons/conversation/views/EmbedComposer.vue", "utf8");
  assert.match(view, /v-show="available && authenticated"/, "mounted only after credential-ack");
  assert.doesNotMatch(view, /ChatHost/);
});

test("/chat, /c/:id and agentia:embed-start stay as they were; /embed/composer stays credential-gated", () => {
  const routes = readFileSync("src/addons/conversation/index.ts", "utf8");
  assert.match(routes, /path: "\/chat",\n\s+name: "chat",\n\s+component: authenticatedRoute\(chatView\(\(\) => import\("\.\/views\/Home\.vue"\)\)\),\n\s+meta: \{ requiresAuth: true \}/);
  assert.match(routes, /path: "\/c\/:id",\n\s+name: "conversation",\n\s+component: authenticatedRoute\(chatView\(\(\) => import\("\.\/views\/Conversation\.vue"\)\)\)/);
  assert.match(routes, /path: "\/embed\/composer",[\s\S]{0,400}meta: \{ embedOnly: true \}/);
  assert.match(readFileSync("src/composables/useEmbedHostHandshake.ts", "utf8"), /agentia:embed-start/);
});

// MUYU-582 V8: upward popovers were drawn at y<0 and the layout height ignored them (NUC-REQUEST-582).
test("popover layout reserves normal flow above the trigger without covering host headings; Esc and outside release it", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const proto = window.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  const scroll = proto.scrollIntoView;
  const viewportHeight = window.innerHeight;
  const scrolls: ScrollIntoViewOptions[] = [];
  proto.scrollIntoView = function (options) { if (this.matches('[data-embed]')) scrolls.push(options as ScrollIntoViewOptions); };
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 160 });
  let menuHeight = 382;
  // jsdom has no layout: the island is 160 tall, an open menu menuHeight tall (scrollHeight would miss it).
  proto.getBoundingClientRect = function (this: HTMLElement) {
    const height = this.matches("[data-embed]") ? 160 + (parseFloat(this.style.paddingTop) || 0) : this.matches(".mc-menu, .mc-tools-panel") ? menuHeight : 0;
    const top = this.matches(".mc-menu, .mc-tools-panel") ? 120 + (parseFloat(this.closest<HTMLElement>("[data-embed]")?.style.paddingTop ?? "") || 0) - height : 0;
    return { x: 0, y: top, top, left: 0, right: 0, bottom: top + height, width: 0, height, toJSON() {} } as DOMRect;
  };
  const layouts = () => fake.posts.filter(([type]) => type === "layout").map(([, p]) => `${p.mode}:${p.height}`);
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    assert.equal(layouts().at(-1), "inline:160");
    const plus = view.container.querySelector<HTMLButtonElement>('button.mc-round[aria-haspopup="menu"]')!;
    await React.act(async () => plus.click());
    await settle();
    assert.equal(layouts().at(-1), "inline:422");
    assert.equal(view.container.style.paddingTop, "262px");
    assert.equal(scrolls.length, 0, "wait for host iframe height before scrolling ancestors");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 422 });
    await React.act(async () => fake.viewport(640));
    await settle();
    assert.deepEqual(scrolls.at(-1), { block: "nearest" }, "native zoom: keep the expanded composer inside the host viewport");
    await React.act(async () => { plus.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    assert.equal(layouts().at(-1), "inline:160");
    assert.equal(document.activeElement, plus, "Esc hands focus back to ＋");

    menuHeight = 2000;
    const model = view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!;
    await React.act(async () => model.click());
    await settle();
    assert.equal(layouts().at(-1), "inline:900", "clamped to 900");
    await React.act(async () => { document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true })); });
    await settle();
    assert.equal(layouts().at(-1), "inline:160", "an outside press (transparent area) closes and reports inline");
    assert.equal(view.container.querySelector(".mc-menu:not([hidden])"), null);
  } finally {
    proto.getBoundingClientRect = rect;
    proto.scrollIntoView = scroll;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: viewportHeight });
    await view.close();
  }
});

test("F-ESC BODY closes through the menu handler, restores the trigger and releases layout after remount", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  for (let cycle = 0; cycle < 2; cycle++) {
    const fake = fakeChannel();
    const view = await mounted(fake, async () => { throw new Error("no send"); });
    try {
      for (const selector of ['.mc-add > button.mc-round', '[data-testid="mc-model"]']) {
        const trigger = view.container.querySelector<HTMLButtonElement>(selector)!;
        await React.act(async () => trigger.click());
        await settle();
        assert.ok(view.container.querySelector('.mc-menu:not([hidden])'));
        (document.activeElement as HTMLElement).blur();
        assert.equal(document.activeElement, document.body);
        const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        await React.act(async () => { document.body.dispatchEvent(escape); });
        await settle();
        assert.equal(!!view.container.querySelector('.mc-menu:not([hidden])'), false);
        assert.equal(document.activeElement, trigger);
        assert.equal(escape.defaultPrevented, true);
        assert.equal(fake.posts.filter(([type]) => type === "layout").at(-1)?.[1].mode, "inline");
      }
      assert.deepEqual(writes, []);
      assert.equal(fake.submissions.length, 0);
    } finally { await view.close(); }
    const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, false, "unmounted listeners cannot consume Esc");
  }
});

test("F-ESC ignores composing, handled keys, other inputs and inactive instances; session reset remains closed", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const first = await mounted(fakeChannel(), async () => { throw new Error("no send"); });
  const second = await mounted(fakeChannel(), async () => { throw new Error("no send"); });
  const input = document.createElement("input");
  document.body.append(input);
  try {
    const trigger = second.container.querySelector<HTMLButtonElement>('.mc-add > button.mc-round')!;
    await React.act(async () => trigger.click());
    await settle();
    (document.activeElement as HTMLElement).blur();
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { key: "Enter" }]) {
      const event = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
      await React.act(async () => { document.body.dispatchEvent(event); });
      assert.equal(event.defaultPrevented, false);
      assert.ok(second.container.querySelector('.mc-menu:not([hidden])'));
    }
    const handled = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    await React.act(async () => { document.body.dispatchEvent(handled); });
    assert.ok(second.container.querySelector('.mc-menu:not([hidden])'));
    const other = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await React.act(async () => { input.dispatchEvent(other); });
    assert.equal(other.defaultPrevented, false);
    assert.ok(second.container.querySelector('.mc-menu:not([hidden])'));
    await React.act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await settle();
    assert.equal(!!second.container.querySelector('.mc-menu:not([hidden])'), false);
    assert.equal(document.activeElement, trigger, "only the active instance restores focus");
    await React.act(async () => { trigger.click(); });
    await settle();
    await React.act(async () => { window.dispatchEvent(new window.Event("nucleagent:session-change")); });
    await settle();
    assert.equal(!!second.container.querySelector('.mc-menu:not([hidden])'), false);
  } finally { input.remove(); await second.close(); await first.close(); }
});

test("embed styles: bottom-anchored root, bounded scrollable menus and 160 floor; /chat CSS and copy unchanged", async () => {
  const view = readFileSync("src/addons/conversation/views/EmbedComposer.vue", "utf8");
  assert.match(view, /\.embed-composer \{ height: 100%; display: flex; flex-direction: column; justify-content: flex-end;/);
  const css = readFileSync("src/chat-react/chat.css", "utf8");
  const embed = css.slice(css.indexOf("/* MUYU-582 V7 /embed/composer"));
  for (const sel of [".mc-add > .mc-menu", ".mc-model-picker > .mc-menu", ".mc-tools-panel"]) {
    assert.ok(embed.includes(`[data-embed="composer"] ${sel}`), sel);
  }
  assert.match(embed, /max-height: min\(420px, calc\(var\(--embed-menu-max, 350px\) - 8px\)\)/);
  assert.match(embed, /\[data-embed="composer"\] \.mc-composer \{ min-height: 160px;/);
  assert.match(embed, /\[data-embed="composer"\] \.mc-model-picker > \.mc-menu \{ overflow: auto; \}/);
  assert.match(embed, /\[data-embed="composer"\] \.mc-tools-panel:not\(\[hidden\]\) \{ overflow: hidden; display: flex; flex-direction: column; \}/, "the list scrolls inside a fixed panel, without a second outer scrollbar");
  assert.match(embed, /\[data-embed="composer"\] \.mc-model-picker \.mc-list, \[data-embed="composer"\] \.mc-tools-panel \.mc-grants \{ flex: 0 1 auto; min-height: 0; \}/);
  for (const rule of embed.split("\n").filter((line) => line.includes("{"))) assert.match(rule, /^\[data-embed="composer"\]/, rule);
  assert.match(css, /\.mc-menu \{\n  position: absolute;\n  bottom: calc\(100% \+ 8px\);/);
  assert.match(css, /\.mc-model-picker > \.mc-menu \{[^}]*width: 20rem; max-width: calc\(100vw - 1rem\); max-height: min\(500px, calc\(100dvh - 230px\)\);/);
  assert.match(css, /\.mc-composer \{\n  position: relative;\n  max-width: var\(--mc-col\);[\s\S]{0,400}transition: border-color 0\.12s;\n\}/);
  const { ZH_STRINGS } = await import("../src/chat-react/islandStringsZh.ts");
  const { EN_STRINGS } = await import("../src/chat-react/islandStringsEn.ts");
  assert.equal(ZH_STRINGS.newPlaceholder, "描述你的任务");
  assert.equal(EN_STRINGS.newPlaceholder, "Describe your task");
  // Same copy as Agentia's home card (agentia-engine-web i18n inputPlaceholder).
  assert.equal(ZH_STRINGS.embedPlaceholder, "描述你要完成的事务……\n例如：帮我起草一份 M0 阶段核心团队招募邮件…");
  assert.equal(EN_STRINGS.embedPlaceholder, "Describe the task you want to accomplish…");
  assert.match(readFileSync("src/chat-react/ChatApp.tsx", "utf8"), /placeholder=\{t\(isNew \? "chatReact\.newPlaceholder"|chatReact\.newPlaceholder/);
  assert.match(readFileSync("src/chat-react/mountComposer.tsx", "utf8"), /placeholder=\{t\("chatReact\.embedPlaceholder"\)\}/);
});

// MUYU-582 b10: the embed model list opens on the selected row without a half-cut row under the search box.
test("b10 model list: opens scrolled to a row edge with the selected row fully visible (embed only)", async () => {
  typed = { chat: [DEFAULT, { ...DEFAULT, model: "doubao-seed-evolving" }, ...Array.from({ length: 6 }, (_, i) => ({ ...DEFAULT, model: `m-${i}` }))] };
  response = backend;
  const fake = fakeChannel();
  const proto = window.HTMLElement.prototype;
  const saved = (["offsetTop", "offsetHeight"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)!] as const);
  const rows = (el: HTMLElement) => [...(el.closest(".mc-list")?.querySelectorAll<HTMLElement>(".mc-menu-item, .mc-menu-label") ?? [])];
  // jsdom has no layout: list at y=50 in the menu, 40px rows starting 13px into it (a scrollIntoView edge would cut one).
  Object.defineProperty(proto, "offsetTop", { configurable: true, get(this: HTMLElement) { return this.matches(".mc-list") ? 50 : this.matches(".mc-menu-item, .mc-menu-label") ? 63 + rows(this).indexOf(this) * 40 : 0; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return this.matches(".mc-menu-item, .mc-menu-label") ? 40 : 0; } });
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    const list = view.container.querySelector<HTMLElement>(".mc-list")!;
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 45 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2000 });
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-model"]')!.click());
    await settle();
    const selected = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
    const y = selected.offsetTop - 50;
    assert.ok(y > 45, "selected row starts below the first view, so the list had to scroll");
    assert.equal((list.scrollTop - 13) % 40, 0, `scrollTop ${list.scrollTop} sits on a row edge`);
    assert.ok(y >= list.scrollTop && y + 40 <= list.scrollTop + 45 + 40, "selected row is the first full row");
  } finally {
    for (const [key, d] of saved) Object.defineProperty(proto, key, d);
    await view.close();
  }
});

// MUYU-582 V11: prefill writes the draft without focus or send; host chips are read-only; window blur closes menus.
function v11Channel() {
  const fake = fakeChannel();
  let prefill: ((text: string, mode: "replace" | "append") => string | null) | undefined;
  const listeners = new Set<() => void>();
  const state = { ...fake.channel.state, chips: [] as Array<{ kind: string; id: string; label: string }> };
  Object.assign(fake.channel, {
    state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => void listeners.delete(listener); },
    onPrefill: (listener: typeof prefill) => { prefill = listener; return () => { prefill = undefined; }; },
  });
  return { ...fake, prefill: (text: string, mode: "replace" | "append") => prefill!(text, mode),
    chips: (chips: typeof state.chips) => { state.chips = chips; for (const l of [...listeners]) l(); } };
}

test("V11 prefill: replace/append set the draft, keep the focused element, never send; layout re-measured", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = v11Channel();
  const outside = document.createElement("button");
  document.body.append(outside);
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    await type(view.container, "键入的草稿");
    outside.focus();
    let result: string | null = "unset";
    await React.act(async () => { result = fake.prefill("第一行\n第二行", "replace"); });
    await settle();
    assert.equal(result, null, "applied");
    const input = view.container.querySelector("textarea")!;
    assert.equal(input.value, "第一行\n第二行");
    assert.equal(document.activeElement, outside, "focus not taken");
    await React.act(async () => { fake.prefill("语音转写", "append"); });
    await settle();
    assert.equal(input.value, "第一行\n第二行\n语音转写", "append joins with one newline");
    await React.act(async () => { fake.prefill("", "replace"); fake.prefill("只此", "append"); });
    await settle();
    assert.equal(input.value, "只此", "append to an empty draft adds no separator");
    await React.act(async () => { fake.prefill("尾", "append"); fake.prefill("x".repeat(3999), "append"); });
    await settle();
    assert.equal(input.value, "只此\n尾", "an append beyond 4000 is refused, draft kept");
    assert.equal(fake.prefill("x".repeat(3999), "append"), "TEXT_TOO_LONG");
    assert.equal(document.activeElement, outside);
    assert.equal(fake.submissions.length, 0, "never sends");
  } finally { outside.remove(); await view.close(); }
});

test("V11 context chips: read-only labels (no button, not editable), empty clears, never in the create payload", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = v11Channel();
  const created: Array<Record<string, unknown>> = [];
  const view = await mounted(fake, async (payload) => { created.push(payload); return { id: "1" }; });
  try {
    await React.act(async () => fake.chips([{ kind: "employee", id: "e1", label: "小王" }, { kind: "knowledge", id: "k1", label: "产品手册" }, { kind: "connector", id: "c1", label: "飞书" }]));
    await settle();
    const shelf = view.container.querySelector('[data-testid="mc-context-chips"]')!;
    assert.ok(shelf, "chips shown");
    assert.deepEqual([...shelf.querySelectorAll("[data-kind]")].map((n) => `${n.getAttribute("data-kind")}:${n.textContent}`), ["employee:小王", "knowledge:产品手册", "connector:飞书"]);
    assert.equal(shelf.querySelectorAll("button, input, textarea, [contenteditable], [tabindex]").length, 0, "nothing to edit or remove");
    await type(view.container, "回复OK");
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    fake.commit();
    await settle();
    assert.equal(created.length, 1);
    assert.doesNotMatch(JSON.stringify(created[0]) + JSON.stringify({ ...fake.submissions[0], run: undefined }), /小王|产品手册|飞书|e1|k1|c1/, "not in any payload");
    await React.act(async () => fake.chips([]));
    await settle();
    assert.equal(view.container.querySelector('[data-testid="mc-context-chips"]'), null, "empty array clears");
  } finally { await view.close(); }
});

test("V11 window blur closes open menus, reports inline, keeps the draft", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = v11Channel();
  const proto = window.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function (this: HTMLElement) {
    const height = this.matches("[data-embed]") ? 160 + (parseFloat(this.style.paddingTop) || 0) : this.matches(".mc-menu, .mc-tools-panel") ? 382 : 0;
    const top = this.matches(".mc-menu, .mc-tools-panel") ? 120 + (parseFloat(this.closest<HTMLElement>("[data-embed]")?.style.paddingTop ?? "") || 0) - height : 0;
    return { x: 0, y: top, top, left: 0, right: 0, bottom: top + height, width: 0, height, toJSON() {} } as DOMRect;
  };
  const layouts = () => fake.posts.filter(([type]) => type === "layout").map(([, p]) => `${p.mode}:${p.height}`);
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    await type(view.container, "草稿不变");
    for (const open of ['button.mc-round[aria-haspopup="menu"]', '[data-testid="mc-model"]']) {
      await React.act(async () => view.container.querySelector<HTMLButtonElement>(open)!.click());
      await settle();
      assert.equal(layouts().at(-1), "inline:422", open);
      const before = fake.posts.length;
      await React.act(async () => { window.dispatchEvent(new window.FocusEvent("blur")); });
      await settle();
      assert.equal(view.container.querySelector(".mc-menu:not([hidden])"), null, `${open} closed`);
      assert.equal(layouts().at(-1), "inline:160");
      assert.deepEqual(fake.posts.slice(before).map(([type]) => type), ["layout"], "only layout is posted");
      assert.equal(view.container.querySelector("textarea")!.value, "草稿不变");
    }
  } finally { proto.getBoundingClientRect = rect; await view.close(); }
});

test("V11 scope: /chat (ChatApp) has no prefill, chips or blur hooks; embed-only CSS for chips", () => {
  const app = readFileSync("src/chat-react/ChatApp.tsx", "utf8");
  assert.doesNotMatch(app, /onPrefill|mc-context-chips|addEventListener\("blur"/);
  const css = readFileSync("src/chat-react/chat.css", "utf8");
  assert.match(css, /\[data-embed="composer"\] \.mc-context-chips/);
});

// MUYU-582 implementation-a layoutV4 (BOUNDARY-FROZEN.md): with a v4 host the island never grows the flow, never scrolls
// the host, reports expanded + popoverRect in inline-box coordinates, shows the menu only after the host's ack.
test("layoutV4: no paddingTop/scrollIntoView; expanded + popoverRect 8px from ＋; shown after ack; inline on Esc and blur", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const proto = window.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  const scroll = proto.scrollIntoView;
  const scrolls: unknown[] = [];
  proto.scrollIntoView = function () { if (this.matches("[data-embed]")) scrolls.push(1); };
  const box = (top: number, left: number, width: number, height: number) => ({ x: left, y: top, top, left, right: left + width, bottom: top + height, width, height, toJSON() {} }) as DOMRect;
  proto.getBoundingClientRect = function (this: HTMLElement) {
    if (this.matches("[data-embed]")) return box(1, 0, 720, 185);
    if (this.matches(".mc-round[aria-haspopup=menu]")) return box(131, 12, 32, 32);
    if (this.matches(".mc-menu, .mc-tools-panel")) return box(0, 0, 380, 300);
    return box(0, 0, 0, 0);
  };
  const layouts = () => fake.posts.filter(([type]) => type === "layout").map(([, p]) => p);
  const view = await mounted(fake, async () => ({ id: "1" }));
  const host = (payload: Record<string, unknown>) => React.act(async () => { (fake.channel as unknown as { hostSend(p: Record<string, unknown>): void }).hostSend(payload); });
  try {
    await host({ layout: "inline", maxMenuHeight: 300, safeArea: { top: -200, bottom: 600, left: 8, right: 712, seq: 1 } });
    await settle();
    const plus = view.container.querySelector<HTMLButtonElement>('button.mc-round[aria-haspopup="menu"]')!;
    await React.act(async () => plus.click());
    await settle();
    const open = layouts().at(-1)!;
    assert.equal(open.mode, "expanded");
    assert.equal(open.height, 185, "inline height unchanged by the menu");
    assert.deepEqual(open.popoverRect, { x: 12, y: 171, w: 380, h: 300, basis: 1 }, "below ＋ by 8px, left-aligned");
    assert.equal(view.container.style.paddingTop, "", "never grows the document flow");
    assert.deepEqual(scrolls, [], "never scrolls the host");
    const menu = view.container.querySelector<HTMLElement>(".mc-add > .mc-menu")!;
    assert.equal(menu.dataset.embedPending, "true", "hidden until the host acks");
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: { top: -200, bottom: 600, left: 8, right: 712, seq: 1 } });
    await settle();
    assert.equal(menu.dataset.embedPending, undefined, "shown after ack");
    assert.equal(menu.style.top, "170px", "fixed inside the island (its own box): 8px under ＋");
    assert.equal(view.container.style.top, "1px", "pinned where it sat (bottom-anchored island 1px below the frame top): zero shift");
    await React.act(async () => { plus.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle();
    assert.deepEqual(layouts().at(-1), { mode: "inline", height: 185 });
    assert.equal(document.activeElement, plus);
    await React.act(async () => plus.click());
    await settle();
    assert.equal(layouts().at(-1)!.mode, "expanded");
    await React.act(async () => { window.dispatchEvent(new window.FocusEvent("blur")); });
    await settle();
    assert.deepEqual(layouts().at(-1), { mode: "inline", height: 185 }, "a host press closes it");
    assert.ok(layouts().every((p) => p.mode !== "fullscreen"));
  } finally { proto.getBoundingClientRect = rect; proto.scrollIntoView = scroll; await view.close(); }
});

test("layoutV4 not negotiated (no safeArea yet): v3 behaviour kept, no v4 field is ever posted", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  try {
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('button.mc-round[aria-haspopup="menu"]')!.click());
    await settle();
    for (const [type, p] of fake.posts) if (type === "layout") assert.deepEqual(Object.keys(p).sort(), ["height", "mode"]);
  } finally { await view.close(); }
});

test("UNKNOWN keeps the composer empty and locked; only a definite abort/seal hands the full text back once", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const view = await mounted(fake, async () => ({ id: "1" }));
  const ctl = fake.channel as unknown as { fail(e: Error): void };
  try {
    await type(view.container, "不要回填");
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    // An older channel rejected UNKNOWN; the composer must still never put it back into the editable box.
    await React.act(async () => ctl.fail(Object.assign(new Error("unknown"), { name: "EmbedUnknownError" })));
    await settle();
    assert.equal(view.container.querySelector("textarea")!.value, "", "UNKNOWN: never back in the editable box");
    await type(view.container, "第二条");
    await React.act(async () => view.container.querySelector<HTMLButtonElement>('[data-testid="mc-send"]')!.click());
    await settle();
    const { EmbedAbortError } = await vite.ssrLoadModule("/src/composables/embedComposerProtocol.ts");
    await React.act(async () => ctl.fail(new EmbedAbortError("SEALED")));
    await settle();
    assert.equal(view.container.querySelector("textarea")!.value, "第二条", "definite failure: returned once");
  } finally { await view.close(); }
});

// 575 HOST-CONTRACT §2.1/§8 R1: only an `expanded` viewport acks an opening; an inline one while waiting is not success
// (same seq: keep waiting hidden; newer seq: re-place, new basis); a host-initiated inline while shown closes the menu
// without moving focus into the iframe. No timeout ever shows a menu the host has not expanded for.
test("layoutV4 R1: inline while waiting is not an ack; host-initiated inline closes without stealing focus; no timed force-show", async () => {
  typed = { chat: [DEFAULT] };
  response = backend;
  const fake = fakeChannel();
  const proto = window.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  const box = (top: number, left: number, width: number, height: number) => ({ x: left, y: top, top, left, right: left + width, bottom: top + height, width, height, toJSON() {} }) as DOMRect;
  proto.getBoundingClientRect = function (this: HTMLElement) {
    if (this.matches("[data-embed]")) return box(0, 0, 720, 186);
    if (this.matches(".mc-round[aria-haspopup=menu]")) return box(130, 12, 32, 32);
    if (this.matches(".mc-menu, .mc-tools-panel")) return box(0, 0, 380, 300);
    return box(0, 0, 0, 0);
  };
  const layouts = () => fake.posts.filter(([type]) => type === "layout").map(([, p]) => p);
  const view = await mounted(fake, async () => ({ id: "1" }));
  const host = (payload: Record<string, unknown>) => React.act(async () => { (fake.channel as unknown as { hostSend(p: Record<string, unknown>): void }).hostSend(payload); });
  const safe = (seq: number, bottom = 600) => ({ top: -200, bottom, left: 8, right: 712, seq });
  try {
    await host({ layout: "inline", maxMenuHeight: 300, safeArea: safe(1) });
    await settle();
    const plus = view.container.querySelector<HTMLButtonElement>('button.mc-round[aria-haspopup="menu"]')!;
    await React.act(async () => plus.click());
    await settle();
    const menu = view.container.querySelector<HTMLElement>(".mc-add > .mc-menu")!;
    assert.equal(layouts().at(-1)!.mode, "expanded");
    const sent = layouts().length;
    await host({ layout: "inline", maxMenuHeight: 300, safeArea: safe(1) });
    await settle();
    assert.equal(menu.dataset.embedPending, "true", "same-seq inline while waiting: still hidden, not an ack");
    assert.equal(menu.hidden, false, "and still open (waiting)");
    assert.equal(layouts().length, sent, "nothing resent for the same seq");
    await host({ layout: "inline", maxMenuHeight: 300, safeArea: safe(2, 520) });
    await settle();
    const again = layouts().at(-1)!;
    assert.equal(again.mode, "expanded", "newer seq: re-placed and re-requested");
    assert.equal((again.popoverRect as Record<string, unknown>).basis, 2);
    assert.equal(menu.dataset.embedPending, "true");
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();
    assert.equal(menu.dataset.embedPending, "true", "no timed force-show of a menu the host may clip");
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: safe(2, 520) });
    await settle();
    assert.equal(menu.dataset.embedPending, undefined, "shown on the expanded ack");
    // F1: the host follows a geometry change while expanded (new seq): same side re-placed, new basis, menu stays visible.
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: safe(3, 500) });
    await settle();
    assert.equal((layouts().at(-1)!.popoverRect as Record<string, unknown>).basis, 3);
    assert.equal(menu.dataset.embedPending, undefined, "no flicker while the host follows");
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: safe(3, 500) });
    await settle();
    // A sub-page (skills/tools) replaces the open menu: the island stays pinned (no jump), the new rect waits for its ack.
    const pinned = view.container.style.top;
    const panel = Object.assign(document.createElement("div"), { className: "mc-tools-panel" });
    await React.act(async () => { menu.parentElement!.append(panel); menu.hidden = true; });
    await settle();
    assert.equal(view.container.style.top, pinned, "island does not jump while the host re-expands");
    assert.equal(panel.dataset.embedPending, "true", "sub-page hidden until acked");
    assert.equal(layouts().at(-1)!.mode, "expanded");
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: safe(3, 500) });
    await settle();
    assert.equal(panel.dataset.embedPending, undefined, "sub-page shown on its ack");
    await React.act(async () => { panel.remove(); menu.hidden = false; });
    await settle();
    await host({ layout: "expanded", maxMenuHeight: 300, safeArea: safe(3, 500) });
    await settle();
    // Parent-document Esc / outside press / same-seq rejection: the host collapses on its own.
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await host({ layout: "inline", maxMenuHeight: 300, safeArea: safe(2, 520) });
    await settle();
    assert.equal(menu.hidden, true, "host-initiated inline closes the open menu");
    assert.deepEqual(layouts().at(-1), { mode: "inline", height: 186 }, "and reports inline");
    assert.equal(document.activeElement, outside, "focus is not pulled into the composer");
    outside.remove();
  } finally { proto.getBoundingClientRect = rect; await view.close(); }
});
