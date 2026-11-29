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
const t = (key: string) => key;

before(async () => {
  const dom = new JSDOM("", { url: "https://nucleagent-core-web.dev.ndaeweb.com/" });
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
    listProviders: async () => [{ id: 1, name: "provider", isActive: true, config: { models: ["deepseek-v4-1-flash-261017", "doubao-seed-evolving"] } }],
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
  return {
    submissions, posts, commit: () => release?.(true), abort: () => release?.(false),
    channel: {
      state: { authenticated: true, hostOrigin: "https://agentia.dev.ndaeweb.com", slot: "s1", userId: "7", awaiting: false },
      subscribe: () => () => {},
      onHost: () => () => {},
      post: (type: string, payload: Record<string, unknown>) => void posts.push([type, payload]),
      // Mirrors the real channel: nothing runs until the host commit arrives.
      submit: (submission: Submission) => { submissions.push(submission); return new Promise((resolve, reject) => {
        release = (ok) => ok ? submission.run("11111111-2222-4333-8444-555555555555").then(resolve, reject) : reject(new Error("aborted"));
      }); },
      revoke() {},
      onMessage() {},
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
  for (let wait = 0; wait < 400 && !(container.querySelector("textarea") && fake.posts.some(([type]) => type === "model")); wait++) await settle();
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
