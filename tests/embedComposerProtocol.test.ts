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
  opts: { configured?: string; storage?: Map<string, string>; topLevel?: boolean } = {}) {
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
    assert.deepEqual(h.last("ready")!.capabilities, { composer: true, nativeComposer: true, idempotencyLookup: true, receipts: true, seal: true });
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
    assert.ok(send.outcome() instanceof EmbedUnknownError);
    assert.equal(embedComposerChannel()!.state.awaiting, true, "locked until resolved");
    await assert.rejects(h.submit().promise, EmbedUnknownError, "no new send while unknown");
    await h.deliver("commit", commit());
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: false });
    assert.equal(runs, 1, "commit replay and resolve never create");
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "pending" });
    state = "created";
    await h.deliver("resolve", { requestId: RID, clientRequestId: RID, seal: true });
    assert.deepEqual(h.last("resolved"), { version: 1, slot: "s1", requestId: RID, clientRequestId: RID, status: "created", conversationId: "1627", receipt: "r" });
    assert.equal(embedComposerChannel()!.state.awaiting, false);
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
