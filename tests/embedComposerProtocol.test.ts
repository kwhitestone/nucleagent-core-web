import assert from "node:assert/strict";
import test from "node:test";

import {
  EMBED_COMPOSER_RELEASED,
  EmbedAbortError,
  EmbedUnknownError,
  embedComposerMessage,
  installEmbedComposerProtocol,
  embedComposerChannel,
  tokenUserId,
  type EmbedComposerDeps,
  type Submission,
} from "../src/composables/embedComposerProtocol.ts";
import type { ClientRequestLookup } from "../src/addons/conversation/api/clientRequest.ts";
import * as token from "../src/utils/token.ts";

// MUYU-582 V7 contract v2: Nuc sends intent from the native composer; Nuc creates only after the host commit.
const HOST = "https://agentia.test";
const RID = "11111111-2222-4333-8444-555555555555";
const RID2 = "11111111-2222-4333-8444-666666666666";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
const jwt = (userId: number) => `h.${Buffer.from(JSON.stringify({ userId })).toString("base64url")}.s`;

type Sent = { type: string; payload: Record<string, unknown> };
interface Harness {
  deliver(type: string, payload: Record<string, unknown>, origin?: string, source?: unknown): Promise<void>;
  sent: Sent[];
  types(): string[];
  last(type: string): Record<string, unknown> | undefined;
  runs: string[];
  lookups: string[];
  seals: string[];
  storage: Map<string, string>;
  submit(over?: Partial<Submission>): { promise: Promise<unknown>; outcome: () => unknown };
}

async function embedded(run: (h: Harness) => Promise<void>, over: { lookup?: EmbedComposerDeps["lookup"]; seal?: EmbedComposerDeps["seal"]; run?: (id: string) => Promise<{ conversationId?: number; generationId?: number }> } = {},
  opts: { configured?: string; storage?: Map<string, string>; topLevel?: boolean; delay?: (ms: number) => Promise<void> } = {}) {
  const sent: Sent[] = [];
  const runs: string[] = [];
  const lookups: string[] = [];
  const seals: string[] = [];
  const storage = opts.storage ?? new Map<string, string>();
  let listener: ((event: unknown) => void) | undefined;
  const parent = { postMessage: (data: Sent, origin: string) => { assert.equal(origin, HOST); sent.push(data); } };
  const saved = ["window", "localStorage", "CustomEvent"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: function CustomEvent() { return {}; } });
  const win: Record<string, unknown> = {
    addEventListener: (_: string, handler: (event: unknown) => void) => { listener = handler; },
    removeEventListener: () => { listener = undefined; },
    dispatchEvent: () => true,
  };
  win.parent = opts.topLevel ? win : parent;
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
  let n = 0;
  const created = new Map<string, number>();
  const deps: EmbedComposerDeps = {
    lookup: over.lookup ?? (async (_operation, id) => {
      lookups.push(id);
      const cid = created.get(id);
      return cid ? { status: "created", clientRequestId: id, conversationId: cid, kind: "chat", receipt: `receipt-created-${id}` } : { status: "not_found", clientRequestId: id };
    }),
    seal: over.seal ?? (async (id, kind) => { seals.push(`${id}:${kind}`); return { status: "absent", clientRequestId: id, kind, receipt: `receipt-absent-${id}` }; }),
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value), removeItem: (key) => void storage.delete(key) },
    exchange: async (credential) => credential === "good" ? jwt(7) : null,
    uuid: () => (++n === 1 ? RID : RID2),
    ...(opts.delay ? { delay: opts.delay } : {}),
  };
  const uninstall = installEmbedComposerProtocol(opts.configured ?? HOST, deps);
  const deliver = async (type: string, payload: Record<string, unknown>, origin = HOST, source: unknown = parent) => {
    listener?.({ data: { type: `nucleagent:embed-${type}`, payload: { version: 1, slot: "s1", ...payload } }, origin, source });
    await settle();
  };
  const submit = (extra: Partial<Submission> = {}) => {
    let outcome: unknown = "pending";
    const promise = embedComposerChannel()!.submit({
      kind: "chat", operation: "conversation", title: "回复OK", counts: { attachments: 1, skills: 2, tools: 0 }, model: { providerId: 1, model: "deepseek-v4-1-flash-261017" },
      run: over.run ?? (async (id) => { runs.push(id); created.set(id, 1627); return { conversationId: 1627 }; }),
      ...extra,
    });
    promise.then((value) => { outcome = value; }, (error) => { outcome = error; });
    return { promise, outcome: () => outcome };
  };
  try {
    await run({
      deliver, sent, runs, lookups, seals, storage, submit,
      types: () => sent.map((m) => m.type.replace("nucleagent:embed-", "")),
      last: (type) => sent.filter((m) => m.type === `nucleagent:embed-${type}`).at(-1)?.payload,
    });
  } finally {
    uninstall();
    token.clearAccessToken();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const handshake = async (h: Harness) => {
  await h.deliver("init", { hostOrigin: HOST, requestId: "r0" });
  await h.deliver("credential", { requestId: "r0", ucToken: "good" });
};
const commit = (extra: Record<string, unknown> = {}) => ({ requestId: RID, clientRequestId: RID, taskId: 501, ...extra });

test("composer is released only behind the protocol gate", () => assert.equal(EMBED_COMPOSER_RELEASED, true));

test("schema is exact: host sends no input; extra keys, wrong version, bad ids are dropped", () => {
  const ok = { type: "nucleagent:embed-init", payload: { version: 1, slot: "s", hostOrigin: HOST, requestId: "r" } };
  assert.ok(embedComposerMessage(ok));
  assert.equal(embedComposerMessage({ ...ok, extra: 1 }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, version: 2 } }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, ucToken: "x" } }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, slot: "" } }), null);
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-ready", payload: ok.payload }), null);
  // v0.1.78 host-driven intent is gone: the host may not send intent or input.
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-intent", payload: { version: 1, slot: "s", requestId: RID, input: "x" } }), null);
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { version: 1, slot: "s", ...commit(), input: "x" } }), null);
  assert.ok(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { version: 1, slot: "s", ...commit() } }));
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { version: 1, slot: "s", ...commit({ taskId: 0 }) } }), null);
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { version: 1, slot: "s", ...commit({ clientRequestId: "short" }) } }), null);
  assert.ok(embedComposerMessage({ type: "nucleagent:embed-resolve", payload: { version: 1, slot: "s", requestId: RID, clientRequestId: RID, seal: false } }));
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-resolve", payload: { version: 1, slot: "s", requestId: RID, clientRequestId: RID } }), null);
  assert.ok(embedComposerMessage({ type: "nucleagent:embed-abort", payload: { version: 1, slot: "s", requestId: RID, clientRequestId: RID, reason: "ENGINE_REJECTED" } }));
  assert.ok(embedComposerMessage({ type: "nucleagent:embed-viewport", payload: { version: 1, slot: "s", layout: "expanded", maxMenuHeight: 300 } }));
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-viewport", payload: { version: 1, slot: "s", layout: "expanded", maxMenuHeight: 9000 } }), null);
});

test("intent from the native composer; create only after commit; result carries the receipt", async () => {
  await embedded(async (h) => {
    await handshake(h);
    assert.deepEqual(h.last("ready")!.capabilities, { composer: true, nativeComposer: true, idempotencyLookup: true, receipts: true, seal: true, prefill: true, contextChips: true, layoutV4: true });
    const send = h.submit();
    await settle();
    assert.deepEqual(h.last("intent"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, title: "回复OK", kind: "chat",
      counts: { attachments: 1, skills: 2, tools: 0 }, model: { providerId: 1, model: "deepseek-v4-1-flash-261017" } });
    assert.deepEqual(h.runs, [], "no commit → no create");
    assert.equal(embedComposerChannel()!.state.awaiting, true);
    await h.deliver("commit", commit());
    assert.deepEqual(h.runs, [RID]);
    assert.deepEqual(h.last("result"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: `receipt-created-${RID}` });
    assert.deepEqual(await send.promise, { conversationId: 1627 });
    assert.equal(embedComposerChannel()!.state.awaiting, false);
    assert.equal(embedComposerChannel()!.state.userId, "7");
    assert.doesNotMatch([...h.storage.values()].join(), /good|eyJ/, "no credential or JWT persisted");
  });
});

test("abort before commit creates nothing, restores sending and keeps the draft (rejects with EmbedAbortError)", async () => {
  await embedded(async (h) => {
    await handshake(h);
    const send = h.submit();
    await settle();
    await h.deliver("abort", { requestId: RID, clientRequestId: RID, reason: "ENGINE_REJECTED" });
    assert.ok(send.outcome() instanceof EmbedAbortError);
    assert.equal(embedComposerChannel()!.state.awaiting, false);
    await h.deliver("commit", commit());
    assert.deepEqual(h.runs, [], "a commit after abort must not create");
    assert.equal(h.storage.size, 0);
  });
});

test("duplicate and concurrent commits create once; later commits only look up", async () => {
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await Promise.all([h.deliver("commit", commit()), h.deliver("commit", commit()), h.deliver("commit", commit())]);
    await h.deliver("commit", commit());
    assert.deepEqual(h.runs, [RID]);
    assert.equal(h.types().filter((type) => type === "result").length, 2, "first result + one lookup-only replay");
  });
});

test("commit with a mismatched clientRequestId, wrong slot, or before credential-ack is ignored", async () => {
  await embedded(async (h) => {
    await h.deliver("init", { hostOrigin: HOST, requestId: "r0" });
    await h.deliver("commit", commit());
    await h.deliver("credential", { requestId: "r0", ucToken: "good" });
    h.submit();
    await settle();
    await h.deliver("commit", commit({ clientRequestId: RID2 }));
    await h.deliver("commit", { ...commit(), slot: "other" });
    assert.deepEqual(h.runs, []);
  });
  await embedded(async (h) => {
    await h.deliver("init", { hostOrigin: HOST, requestId: "r0" });
    await h.deliver("credential", { requestId: "r0", ucToken: "bad" });
    assert.deepEqual(h.types(), ["ready"], "rejected credential gets no ack");
    await assert.rejects(h.submit().promise, EmbedAbortError);
  });
});

test("wrong origin, wrong source and top-level window are ignored", async () => {
  await embedded(async (h) => {
    await h.deliver("init", { hostOrigin: "https://evil.test", requestId: "r0" }, "https://evil.test");
    await h.deliver("init", { hostOrigin: HOST, requestId: "r0" }, HOST, {});
    await h.deliver("init", { hostOrigin: "https://evil.test", requestId: "r0" });
    assert.deepEqual(h.sent, []);
  });
  await embedded(async (h) => { await h.deliver("init", { hostOrigin: HOST, requestId: "r0" }); assert.deepEqual(h.sent, []); }, {}, { configured: "" });
  await embedded(async (h) => { await h.deliver("init", { hostOrigin: HOST, requestId: "r0" }); assert.deepEqual(h.sent, []); }, {}, { topLevel: true });
});

test("unknown create outcome: never resent; reported unknown; resolve only looks up and later reports created", async () => {
  let state: ClientRequestLookup["status"] = "pending";
  const lookups: string[] = [];
  let runs = 0;
  await embedded(async (h) => {
    await handshake(h);
    const send = h.submit();
    await settle();
    await h.deliver("commit", commit());
    assert.equal(runs, 1);
    assert.deepEqual(h.last("failure"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "unknown", code: "PENDING" });
    assert.equal(send.outcome(), "pending", "UNKNOWN stays pending: never handed back to the editable draft (BOUNDARY-FROZEN §5)");
    assert.equal(embedComposerChannel()!.state.awaiting, true, "locked until resolved");
    await assert.rejects(h.submit().promise, (e: Error) => e instanceof EmbedAbortError && e.message.includes("BUSY"), "no new send while unknown; that text was not sent");
    await h.deliver("commit", commit());
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: false });
    assert.equal(runs, 1, "commit replay and resolve never create");
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "pending" });
    state = "created";
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: true });
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: "r" });
    assert.equal(embedComposerChannel()!.state.awaiting, false);
    await settle();
    assert.deepEqual(send.outcome(), { conversationId: 1627, generationId: undefined }, "created settles the held send");
    assert.ok(lookups.length >= 3 && lookups.every((id) => id === RID), "same id throughout");
  }, {
    run: async () => { runs++; throw Object.assign(new Error("timeout"), { status: 0 }); },
    lookup: async (_operation, id) => { lookups.push(id); return state === "created" ? { status: "created", clientRequestId: id, conversationId: 1627, receipt: "r" } : { status: state, clientRequestId: id }; },
  });
});

test("definite 4xx failure seals the rid: failed is sent only with an absent receipt", async () => {
  await embedded(async (h) => {
    await handshake(h);
    const send = h.submit();
    await settle();
    await h.deliver("commit", commit());
    assert.deepEqual(h.seals, [`${RID}:chat`]);
    assert.deepEqual(h.last("failure"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "failed", code: "model_not_allowed", receipt: `receipt-absent-${RID}` });
    assert.equal((send.outcome() as { status?: number }).status, 422, "native error surfaces; draft kept");
  }, { run: async () => { throw Object.assign(new Error("bad"), { status: 422, code: "model_not_allowed" }); } });
  // Seal could not confirm: unknown, never failed.
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await h.deliver("commit", commit());
    assert.equal(h.last("failure")!.status, "unknown");
  }, { run: async () => { throw Object.assign(new Error("bad"), { status: 400 }); }, seal: async (id) => ({ status: "unknown", clientRequestId: id }) });
});

test("resolve with seal on an unknown rid writes the tombstone and answers absent + receipt; seal=false never seals", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: false });
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "unknown" });
    assert.deepEqual(h.seals, []);
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: true });
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "absent", receipt: `receipt-absent-${RID}` });
    assert.deepEqual(h.runs, []);
  });
});

test("reload after commit: the persisted request only looks up, never creates", async () => {
  const storage = new Map<string, string>();
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await h.deliver("commit", commit());
  }, { run: async () => { throw Object.assign(new Error("timeout"), { status: 0 }); }, lookup: async (_o, id) => ({ status: "pending", clientRequestId: id }) }, { storage });
  let runs = 0;
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("commit", commit());
    assert.equal(runs, 0);
    assert.equal(h.last("result")!.conversationId, "1627");
  }, { run: async () => { runs++; return { conversationId: 9 }; }, lookup: async (_o, id) => ({ status: "created", clientRequestId: id, conversationId: 1627 }) }, { storage });
});

test("reload before commit: the draft is gone, so commit seals and reports failed (nothing was sent)", async () => {
  const storage = new Map<string, string>();
  await embedded(async (h) => { await handshake(h); h.submit(); await settle(); }, {}, { storage });
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("commit", commit());
    assert.deepEqual(h.runs, []);
    assert.deepEqual(h.seals, [`${RID}:chat`]);
    assert.equal(h.last("failure")!.code, "DRAFT_LOST");
    assert.equal(h.last("failure")!.status, "failed");
  }, {}, { storage });
});

test("slot change resets authentication and pending sends", async () => {
  await embedded(async (h) => {
    await handshake(h);
    const send = h.submit();
    await settle();
    await h.deliver("init", { hostOrigin: HOST, requestId: "r1", slot: "s2" });
    assert.ok(send.outcome() instanceof EmbedAbortError);
    assert.equal(embedComposerChannel()!.state.authenticated, false);
  });
});

test("media submissions report operation media and kind image", async () => {
  await embedded(async (h) => {
    await handshake(h);
    h.submit({ kind: "image", operation: "media", run: async () => ({ generationId: 44, conversationId: 12 }) });
    await settle();
    assert.equal(h.last("intent")!.kind, "image");
    await h.deliver("commit", commit());
    assert.equal(h.last("result")!.generationId, "44");
  }, { lookup: async (_o, id) => ({ status: "created", clientRequestId: id, generationId: 44, conversationId: 12, receipt: "m" }) });
});

test("tokenUserId reads only a positive userId claim", () => {
  assert.equal(tokenUserId(jwt(7)), "7");
  assert.equal(tokenUserId("x"), null);
  assert.equal(tokenUserId(jwt(0)), null);
});

// MUYU-582 V11 contract v3: host → Nuc prefill (text only, never sends/focuses) and read-only context chips.
const RIDP = "pppppppppppppppp-0001";
const RIDP2 = "pppppppppppppppp-0002";
const ack = (h: Harness, type: string) => h.sent.filter((m) => m.type === `nucleagent:embed-${type}-ack`).map((m) => m.payload);

test("V11 prefill: applied once per requestId (duplicate acked, not rewritten); queued until the composer listens", async () => {
  await embedded(async (h) => {
    await handshake(h);
    assert.deepEqual(h.last("ready")!.capabilities, { composer: true, nativeComposer: true, idempotencyLookup: true, receipts: true, seal: true, prefill: true, contextChips: true, layoutV4: true });
    const writes: string[] = [];
    await h.deliver("prefill", { requestId: RIDP, text: "第一行\n第二行", mode: "replace" });
    assert.deepEqual(ack(h, "prefill"), [], "no composer yet: queued, not acked");
    const off = embedComposerChannel()!.onPrefill((text, mode) => { writes.push(`${mode}:${text}`); return null; });
    await settle();
    assert.deepEqual(writes, ["replace:第一行\n第二行"]);
    await h.deliver("prefill", { requestId: RIDP2, text: "追加", mode: "append" });
    await h.deliver("prefill", { requestId: RIDP2, text: "追加", mode: "append" });
    assert.deepEqual(writes, ["replace:第一行\n第二行", "append:追加"]);
    assert.deepEqual(ack(h, "prefill"), [
      { version: 1, slot: "s1", requestId: RIDP, status: "applied" },
      { version: 1, slot: "s1", requestId: RIDP2, status: "applied" },
      { version: 1, slot: "s1", requestId: RIDP2, status: "duplicate" },
    ]);
    assert.ok(!h.types().includes("intent"), "prefill never sends");
    off();
  });
});

test("V11 prefill rejected without writing: unauthenticated, slot, version, too long, bad mode, extra key; wrong origin dropped", async () => {
  await embedded(async (h) => {
    await h.deliver("init", { hostOrigin: HOST, requestId: "r0" });
    const writes: string[] = [];
    embedComposerChannel()!.onPrefill((text) => { writes.push(text); return null; });
    await h.deliver("prefill", { requestId: RIDP, text: "x", mode: "replace" });
    await h.deliver("credential", { requestId: "r0", ucToken: "good" });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0003", text: "x", mode: "replace", slot: "other" });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0004", text: "x", mode: "replace", version: 2 });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0005", text: "字".repeat(4001), mode: "replace" });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0006", text: "x", mode: "prepend" });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0007", text: "x", mode: "replace", send: true });
    await h.deliver("prefill", { requestId: "pppppppppppppppp-0008", text: "x", mode: "replace" }, "https://evil.test");
    assert.deepEqual(writes, []);
    assert.deepEqual(ack(h, "prefill").map((p) => `${p.requestId}:${p.status}:${p.code}`), [
      `${RIDP}:rejected:NOT_AUTHENTICATED`,
      "pppppppppppppppp-0003:rejected:SLOT_MISMATCH",
      "pppppppppppppppp-0004:rejected:VERSION_UNSUPPORTED",
      "pppppppppppppppp-0005:rejected:TEXT_TOO_LONG",
      "pppppppppppppppp-0006:rejected:INVALID_MODE",
      "pppppppppppppppp-0007:rejected:INVALID_PAYLOAD",
    ]);
    assert.doesNotMatch(JSON.stringify(ack(h, "prefill")), /字|"text"/, "rejections never echo the text");
    // A rejected id may be retried and applied later.
    await h.deliver("prefill", { requestId: RIDP, text: "ok", mode: "replace" });
    assert.deepEqual(writes, ["ok"]);
  });
  // Unconfigured origins and the top-level window: nothing is installed, nothing answers.
  await embedded(async (h) => { await h.deliver("prefill", { requestId: RIDP, text: "x", mode: "replace" }); assert.deepEqual(h.sent, []); assert.equal(embedComposerChannel(), null); }, {}, { configured: "" });
  await embedded(async (h) => { await h.deliver("prefill", { requestId: RIDP, text: "x", mode: "replace" }); assert.deepEqual(h.sent, []); }, {}, { topLevel: true });
});

test("V11 context chips: display state only; empty clears; unknown kind, too many, long label rejected (state kept)", async () => {
  await embedded(async (h) => {
    await handshake(h);
    const chips = [{ kind: "employee", id: "e1", label: "小王" }, { kind: "knowledge", id: "k1", label: "产品手册" }, { kind: "connector", id: "c1", label: "飞书" }];
    await h.deliver("context-chips", { requestId: RIDP, chips });
    assert.deepEqual(embedComposerChannel()!.state.chips, chips);
    await h.deliver("context-chips", { requestId: "pppppppppppppppp-0010", chips: [{ kind: "robot", id: "r", label: "x" }] });
    await h.deliver("context-chips", { requestId: "pppppppppppppppp-0011", chips: Array.from({ length: 11 }, (_, i) => ({ kind: "employee", id: `e${i}`, label: "x" })) });
    await h.deliver("context-chips", { requestId: "pppppppppppppppp-0012", chips: [{ kind: "employee", id: "e", label: "长".repeat(41) }] });
    await h.deliver("context-chips", { chips: [{ kind: "employee", id: "e", label: "x", extra: 1 }] });
    assert.deepEqual(embedComposerChannel()!.state.chips, chips, "rejections keep the shown chips");
    await h.deliver("context-chips", { chips: [] });
    assert.deepEqual(embedComposerChannel()!.state.chips, []);
    assert.deepEqual(ack(h, "context-chips").map((p) => `${p.requestId}:${p.status}:${p.code}`), [
      `${RIDP}:applied:undefined`,
      "pppppppppppppppp-0010:rejected:UNKNOWN_KIND",
      "pppppppppppppppp-0011:rejected:TOO_MANY_CHIPS",
      "pppppppppppppppp-0012:rejected:LABEL_TOO_LONG",
    ], "no requestId → no ack");
    // A new slot starts with no chips.
    await h.deliver("init", { hostOrigin: HOST, requestId: "r1", slot: "s2" });
    assert.deepEqual(embedComposerChannel()!.state.chips, []);
  });
});

test("V11 receipt wait: result waits (≤3s, lookup only) for the signed receipt before reporting created", async () => {
  let calls = 0;
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await h.deliver("commit", commit());
    for (let i = 0; i < 10 && !h.last("result"); i++) await settle();
    assert.equal(calls, 3);
    assert.deepEqual(h.last("result"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: "late" });
    assert.equal(h.runs.length, 1, "created once");
  }, { lookup: async (_o, id) => (++calls < 3 ? { status: "pending", clientRequestId: id } : { status: "created", clientRequestId: id, conversationId: 1627, receipt: "late" }) },
  { delay: async () => {} });
  // Never signed within the budget: created + receiptError as before, after the bounded waits.
  const waits: number[] = [];
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await h.deliver("commit", commit());
    for (let i = 0; i < 10 && !h.last("result"); i++) await settle();
    assert.equal(h.last("result")!.receiptError, "receipt_lookup_failed");
    assert.ok(waits.reduce((a, b) => a + b, 0) <= 3000, `waited ${waits}`);
  }, { lookup: async (_o, id) => ({ status: "pending", clientRequestId: id }) }, { delay: async (ms) => void waits.push(ms) });
});

test("V11 receipt root cause: a just-created conversation looks up as pending + receipt; result carries it at once", async () => {
  let calls = 0;
  await embedded(async (h) => {
    await handshake(h);
    h.submit();
    await settle();
    await h.deliver("commit", commit());
    assert.equal(calls, 1, "no wait needed");
    assert.deepEqual(h.last("result"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: "signed" });
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: false });
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: "signed" }, "existing resource: created, link it");
  }, { lookup: async (_o, id) => { calls++; return { status: "pending", clientRequestId: id, conversationId: 1627, receipt: "signed" }; } }, { delay: async () => {} });
});
