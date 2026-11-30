import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import { JSDOM } from "jsdom";
import { initializeRuntimeFixture } from "./fixtures/runtimeConfig.ts";

let vite: ViteDevServer;
let dom: JSDOM;
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let app: typeof import("../src/chat-react/ChatApp.tsx");
let aui: typeof import("@assistant-ui/react");
let store: typeof import("../src/chat-react/externalStore.ts");
let primitives: typeof import("../src/chat-react/auiPrimitives.ts");
let reducer: typeof import("../src/addons/conversation/task-conversation/core/reducer.ts");
before(async () => {
  dom = new JSDOM("<div id='root'></div>", { url: "https://test.example/" });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  dom.window.HTMLFormElement.prototype.requestSubmit = function () {};
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout });
  vite = await createServer({ appType: "custom", optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  await initializeRuntimeFixture(vite);
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  aui = await import("@assistant-ui/react");
  app = await vite.ssrLoadModule("/src/chat-react/ChatApp.tsx") as typeof app;
  store = await vite.ssrLoadModule("/src/chat-react/externalStore.ts") as typeof store;
  primitives = await vite.ssrLoadModule("/src/chat-react/auiPrimitives.ts") as typeof primitives;
  reducer = await vite.ssrLoadModule("/src/addons/conversation/task-conversation/core/reducer.ts") as typeof reducer;
});
after(async () => { await vite?.close(); dom?.window.close(); });

async function fixture(busy = false) {
  const sent: string[] = [];
  const state = reducer.reduceConversation(reducer.createConversationState("1674"), {
    type: "event.received", event: { protocolVersion: 2, type: "snapshot", conversationKey: "1674", eventId: "snapshot", cursor: "loaded", turnId: "previous",
      streamId: "snapshot", lane: "system", revision: 0, seq: 0, timestamp: "2026-11-30T00:00:00Z",
      snapshot: { status: "completed", hasOlder: false, cursor: "loaded", items: [
        { id: "answer", turnId: "previous", streamId: "answer", lane: "answer", role: "assistant", kind: "text", content: "fixture completed turn",
          status: "complete", revision: 1, seq: 1, timestamp: "2026-11-30T00:00:00Z" },
      ] } },
  });
  let runtime: ReturnType<typeof aui.useExternalStoreRuntime>;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  function Harness() {
    runtime = aui.useExternalStoreRuntime(store.externalStore(state, {
      send: async (text) => { sent.push(text); await pending; }, stop: async () => {},
    }));
    return React.createElement(aui.AssistantRuntimeProvider, { runtime },
      React.createElement(primitives.ThreadPrimitive.ViewportProvider, null,
        React.createElement(app.Composer, { t: (key: string) => key, autoFocus: false,
          settings: { groups: [], model: null, backend: null, busy, allowed: true, pick: async () => {} } as never,
          placeholder: "message" })));
  }
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const input = container.querySelector("textarea")!;
  const send = container.querySelector<HTMLButtonElement>("[data-testid=mc-send]")!;
  return { sent, input, send,
    text: (value: string) => React.act(async () => runtime!.thread.composer.setText(value)),
    key: (init: KeyboardEventInit = {}) => React.act(async () => {
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    }),
    close: async () => { await React.act(async () => { release(); }); await React.act(async () => root.unmount()); },
  };
}

test("loaded conversation: send button positive control uses the real runtime", async () => {
  const view = await fixture();
  try { await view.text("button"); assert.equal(view.send.disabled, false); await React.act(async () => view.send.click()); assert.deepEqual(view.sent, ["button"]); }
  finally { await view.close(); }
});

for (const ctrlKey of [false, true]) test(`sandbox without allow-forms: loaded conversation ${ctrlKey ? "Ctrl+" : ""}Enter submits once through runtime`, async () => {
  const view = await fixture();
  try {
    await view.text("keyboard"); assert.equal(view.send.disabled, false);
    await view.key({ ctrlKey }); await view.key({ ctrlKey }); await view.key({ ctrlKey, repeat: true });
    assert.deepEqual(view.sent, ["keyboard"]);
  } finally { await view.close(); }
});

test("IME, 229, Shift+Enter, empty and pending never submit", async () => {
  const view = await fixture();
  try {
    await view.key(); await view.text("draft");
    for (const init of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) await view.key(init);
    await React.act(async () => view.input.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true })));
    await view.key();
    await React.act(async () => view.input.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true })));
    assert.deepEqual(view.sent, []); assert.equal(view.input.value, "draft");
  } finally { await view.close(); }
  const pending = await fixture(true);
  try { await pending.text("pending"); await pending.key(); await pending.key({ ctrlKey: true }); assert.deepEqual(pending.sent, []); }
  finally { await pending.close(); }
});
