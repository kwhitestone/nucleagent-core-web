import assert from "node:assert/strict";
import test from "node:test";
import { GAP, MIN_H, placePopover, type Box } from "../src/chat-react/embedPlacement.ts";
import { embedComposerMessage } from "../src/composables/embedComposerProtocol.ts";

// MUYU-582 layoutV4 (implementation-a/BOUNDARY-FROZEN.md): menus sit 8px from their own trigger inside the host's safe
// area (below → above → side → limited + scroll → panel), never over the heading, one growth direction per opening.
const inline = { w: 720, h: 186 };
const plus: Box = { top: 120, bottom: 152, left: 12, right: 44 };
const model: Box = { top: 120, bottom: 152, left: 520, right: 660 };
const area = (top: number, bottom: number, left = -300, right = 1000): Box => ({ top, bottom, left, right });
const inside = (p: { x: number; y: number; w: number; h: number }, s: Box) => p.y >= s.top && p.y + p.h <= s.bottom && p.x >= s.left && p.x + p.w <= s.right;

test("below first: 8px under the trigger when the room below fits the natural height", () => {
  const s = area(-200, 600);
  const p = placePopover(plus, s, { w: 380, h: 300 }, false, inline)!;
  assert.equal(p.way, "below");
  assert.equal(p.y - plus.bottom, GAP);
  assert.equal(p.x, plus.left, "＋ menus are left-aligned to the trigger");
  assert.deepEqual(p.grow, { v: "down" });
  assert.ok(inside(p, s));
  const m = placePopover(model, s, { w: 320, h: 300 }, true, inline)!;
  assert.equal(m.x + m.w, model.right, "model menus are right-aligned to the trigger");
});

test("above when below is short; never above the safe top (heading text bottom + 8)", () => {
  const s = area(-400, 200);
  const p = placePopover(plus, s, { w: 380, h: 300 }, false, inline)!;
  assert.equal(p.way, "above");
  assert.equal(plus.top - (p.y + p.h), GAP);
  assert.ok(p.y >= s.top);
  assert.deepEqual(p.grow, { v: "up" });
});

test("side (right, then left) when neither above nor below fits; bottom- or top-aligned, one vertical direction", () => {
  const s = area(-150, 330, -300, 1100);
  const p = placePopover(plus, s, { w: 380, h: 290 }, false, inline)!;
  assert.equal(p.way, "side");
  assert.equal(p.x - plus.right, GAP);
  assert.ok(inside(p, s));
  assert.ok(!(p.y < 0 && p.y + p.h > inline.h), "never both up and down");
});

test("height-limited with inner scroll on the larger side when nothing fits; at least one row", () => {
  const s = area(-40, 330, 0, 720);
  const p = placePopover(plus, s, { w: 380, h: 500 }, false, inline)!;
  assert.equal(p.way, "below-scroll");
  assert.equal(p.y - plus.bottom, GAP);
  assert.equal(p.y + p.h, s.bottom);
  assert.ok(p.h >= MIN_H);
  const up = placePopover(plus, area(-300, 200, 0, 720), { w: 380, h: 500 }, false, inline)!;
  assert.equal(up.way, "above-scroll");
  assert.equal(plus.top - (up.y + up.h), GAP);
});

test("panel inside the safe area when no side has one row; one vertical direction; still opens if tiny", () => {
  const s = area(100, 200, 0, 720);
  const p = placePopover(plus, s, { w: 380, h: 500 }, false, inline)!;
  assert.equal(p.way, "panel");
  assert.ok(inside(p, s));
  const tiny = placePopover(plus, area(150, 170, 0, 720), { w: 380, h: 500 }, false, inline)!;
  assert.equal(tiny.way, "panel");
  assert.ok(tiny.h >= 1 && inside(tiny, area(150, 170, 0, 720)));
});

test("locked re-placement keeps the side it grew to; returns null when that side has no row left", () => {
  const first = placePopover(plus, area(-400, 200), { w: 380, h: 300 }, false, inline)!;
  assert.deepEqual(first.grow, { v: "up" });
  // The host resized: below now fits, but an open menu stays above (limited + scroll).
  const again = placePopover(plus, area(-200, 900), { w: 380, h: 300 }, false, inline, first.grow)!;
  assert.ok(again.grow.v !== "down");
  assert.ok(again.y + again.h <= plus.top - GAP + 0.01);
  assert.equal(placePopover(plus, area(100, 900), { w: 380, h: 300 }, false, inline, first.grow), null);
});

test("390 narrow: width clamps into the safe area, still anchored 8px under the trigger", () => {
  const narrow = { w: 374, h: 186 };
  const s = area(-200, 600, 8, 366);
  const p = placePopover({ top: 120, bottom: 152, left: 12, right: 44 }, s, { w: 380, h: 300 }, false, narrow)!;
  assert.equal(p.w, 358);
  assert.ok(inside(p, s));
  assert.equal(p.y - 152, GAP);
});

const viewport = (extra: Record<string, unknown>) => ({ type: "nucleagent:embed-viewport", payload: { version: 1, slot: "s", layout: "inline", maxMenuHeight: 300, ...extra } });
test("v4 viewport.safeArea is strict: exactly five keys, finite, ordered, seq ≥ 1; anything else drops the message", () => {
  assert.ok(embedComposerMessage(viewport({})), "v3 viewport unchanged");
  assert.ok(embedComposerMessage(viewport({ safeArea: { top: -300, bottom: 500, left: 0, right: 720, seq: 1 } })));
  for (const bad of [
    { top: 0, bottom: 10, left: 0, right: 10 },
    { top: 0, bottom: 10, left: 0, right: 10, seq: 0 },
    { top: 0, bottom: 10, left: 0, right: 10, seq: 1.5 },
    { top: 10, bottom: 10, left: 0, right: 10, seq: 1 },
    { top: 0, bottom: 10, left: 5, right: 1, seq: 1 },
    { top: 0, bottom: Infinity, left: 0, right: 10, seq: 1 },
    { top: "0", bottom: 10, left: 0, right: 10, seq: 1 },
    { top: 0, bottom: 10, left: 0, right: 10, seq: 1, dpr: 1.25 },
    [0, 10, 0, 10, 1],
    null,
  ]) assert.equal(embedComposerMessage(viewport({ safeArea: bad })), null, JSON.stringify(bad));
  assert.equal(embedComposerMessage(viewport({ popoverRect: { x: 0, y: 0, w: 1, h: 1, basis: 1 } })), null, "host never sends popoverRect");
});

// Channel: layoutV4 capability, safe area delivery, and the UNKNOWN draft rule (BOUNDARY-FROZEN.md §5).
import { EmbedAbortError, installEmbedComposerProtocol, embedComposerChannel, type EmbedComposerDeps } from "../src/composables/embedComposerProtocol.ts";
import * as token from "../src/utils/token.ts";
const HOST = "https://agentia.test";
const RID = "11111111-2222-4333-8444-555555555555";
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise<void>((r) => setImmediate(r)); };
const jwt = (userId: number) => `h.${Buffer.from(JSON.stringify({ userId })).toString("base64url")}.s`;
async function channel(run: (h: { deliver(type: string, payload: Record<string, unknown>): Promise<void>; sent: Array<{ type: string; payload: Record<string, unknown> }> }) => Promise<void>, deps: Partial<EmbedComposerDeps> = {}) {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let listener: ((event: unknown) => void) | undefined;
  const parent = { postMessage: (data: { type: string; payload: Record<string, unknown> }) => void sent.push(data) };
  const saved = ["window", "localStorage", "CustomEvent"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: function CustomEvent() { return {}; } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { parent, addEventListener: (_: string, h: (e: unknown) => void) => { listener = h; }, removeEventListener() {}, dispatchEvent: () => true } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
  const store = new Map<string, string>();
  const uninstall = installEmbedComposerProtocol(HOST, {
    lookup: async (_o, id) => ({ status: "pending", clientRequestId: id }), seal: async (id, kind) => ({ status: "absent", clientRequestId: id, kind, receipt: "a" }),
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    exchange: async () => jwt(7), uuid: () => RID, delay: async () => {}, ...deps,
  });
  const deliver = async (type: string, payload: Record<string, unknown>) => { listener?.({ data: { type: `nucleagent:embed-${type}`, payload: { version: 1, slot: "s1", ...payload } }, origin: HOST, source: parent }); await settle(); };
  try {
    await deliver("init", { hostOrigin: HOST, requestId: "r0" });
    await deliver("credential", { requestId: "r0", ucToken: "good" });
    await run({ deliver, sent });
  } finally {
    uninstall(); token.clearAccessToken();
    for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); }
  }
}
const submission = (title: string, run: () => Promise<{ conversationId?: number }>) => ({ kind: "chat" as const, operation: "conversation" as const, title, counts: { attachments: 0, skills: 0, tools: 0 }, model: { providerId: 1, model: "m" }, run });

test("ready declares layoutV4; a valid safe area reaches the composer, an invalid one is dropped", async () => {
  await channel(async (h) => {
    assert.equal(h.sent.find((m) => m.type.endsWith("ready"))!.payload.capabilities && (h.sent.find((m) => m.type.endsWith("ready"))!.payload.capabilities as Record<string, unknown>).layoutV4, true);
    const seen: unknown[] = [];
    embedComposerChannel()!.onHost((kind, payload) => { if (kind === "viewport") seen.push(payload.safeArea ?? null); });
    await h.deliver("viewport", { layout: "inline", maxMenuHeight: 300, safeArea: { top: -200, bottom: 400, left: 8, right: 700, seq: 3 } });
    await h.deliver("viewport", { layout: "inline", maxMenuHeight: 300, safeArea: { top: -200, bottom: 400, left: 8, right: 700 } });
    assert.deepEqual(seen, [{ top: -200, bottom: 400, left: 8, right: 700, seq: 3 }]);
  });
});

test("UNKNOWN never settles the send (no draft return); sealed absent rejects once (text back); created resolves; busy is an abort", async () => {
  await channel(async (h) => {
    const ch = embedComposerChannel()!;
    let outcome: unknown = "pending";
    ch.submit(submission("长文本".repeat(800), async () => { throw Object.assign(new Error("timeout"), { status: 0 }); })).then((v) => { outcome = v; }, (e) => { outcome = e; });
    await settle();
    await assert.rejects(ch.submit(submission("second", async () => ({ conversationId: 1 }))), (e: unknown) => e instanceof EmbedAbortError && e.reason === "BUSY", "a second send while one is open is not sent and comes back");
    await h.deliver("commit", { requestId: RID, clientRequestId: RID, taskId: 5 });
    assert.equal(outcome, "pending", "UNKNOWN: the send stays open, the text is not handed back");
    assert.equal(h.sent.at(-1)!.payload.status, "unknown");
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: false });
    assert.equal(outcome, "pending");
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: true });
    assert.ok(outcome instanceof EmbedAbortError && outcome.reason === "SEALED", "sealed absent: rejected once, so the composer returns the full text");
    assert.equal(embedComposerChannel()!.state.awaiting, false);
  }, { lookup: async (_o, id) => ({ status: "not_found", clientRequestId: id }) });
  await channel(async (h) => {
    const ch = embedComposerChannel()!;
    let outcome: unknown = "pending";
    ch.submit(submission("x", async () => { throw Object.assign(new Error("timeout"), { status: 0 }); })).then((v) => { outcome = v; }, (e) => { outcome = e; });
    await settle();
    await h.deliver("commit", { requestId: RID, clientRequestId: RID, taskId: 5 });
    assert.deepEqual(outcome, { conversationId: 9, generationId: undefined }, "created after UNKNOWN: resolved, nothing returned");
  }, { lookup: async (_o, id) => ({ status: "created", clientRequestId: id, conversationId: 9 }) });
});
