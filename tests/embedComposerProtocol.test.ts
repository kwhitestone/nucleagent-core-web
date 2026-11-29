import assert from "node:assert/strict";
import test from "node:test";

import {
  EMBED_COMPOSER_RELEASED,
  conversationBody,
  embedComposerMessage,
  mediaBody,
  installEmbedComposerProtocol,
  type CommitRequest,
  type EmbedComposerDeps,
} from "../src/composables/embedComposerProtocol.ts";
import type { ClientRequestLookup } from "../src/addons/conversation/api/clientRequest.ts";
import * as token from "../src/utils/token.ts";

const HOST = "https://agentia.test";
const DEFAULT = { providerId: 1, model: "deepseek-v4-1-flash-261017" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

type Sent = { type: string; payload: Record<string, unknown> };
interface Harness {
  deliver(type: string, payload: Record<string, unknown>, origin?: string, source?: unknown): Promise<void>;
  sent: Sent[];
  types(): string[];
  creates: CommitRequest[];
  lookups: string[];
  routes: number[];
  storage: Map<string, string>;
  deps: EmbedComposerDeps;
}

async function embedded(run: (h: Harness) => Promise<void>, override: Partial<EmbedComposerDeps> = {}, opts: { configured?: string; storage?: Map<string, string>; topLevel?: boolean } = {}) {
  const sent: Sent[] = [];
  const creates: CommitRequest[] = [];
  const lookups: string[] = [];
  const routes: number[] = [];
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
  const deps: EmbedComposerDeps = {
    chatModels: async () => [DEFAULT, { providerId: 9, model: "other" }],
    mediaModels: async () => [{ providerId: 3, model: "img" }],
    create: async (request) => { creates.push(request); return 1627; },
    lookup: async (_operation, id) => { lookups.push(id); return { status: "created", clientRequestId: id, conversationId: 1627 }; },
    navigate: (id) => void routes.push(id),
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) },
    exchange: async (credential) => credential === "good" ? "jwt" : null,
    uuid: () => `crid-${++n}`,
    ...override,
  };
  const uninstall = installEmbedComposerProtocol(opts.configured ?? HOST, deps);
  const deliver = async (type: string, payload: Record<string, unknown>, origin = HOST, source: unknown = parent) => {
    listener?.({ data: { type: `nucleagent:embed-${type}`, payload: { version: 1, slot: "s1", ...payload } }, origin, source });
    await settle();
  };
  try {
    await run({ deliver, sent, types: () => sent.map((m) => m.type.replace("nucleagent:embed-", "")), creates, lookups, routes, storage, deps });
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
const commit = (extra: Record<string, unknown> = {}) => ({
  requestId: "r1", clientRequestId: "crid-1", input: "回复OK", model: DEFAULT, attachmentIds: [], skillIds: [], toolIds: [], ...extra,
});

test("composer is released only behind the protocol gate", () => assert.equal(EMBED_COMPOSER_RELEASED, true));

test("schema is exact: extra keys, wrong version, bad ids are dropped", () => {
  const ok = { type: "nucleagent:embed-init", payload: { version: 1, slot: "s", hostOrigin: HOST, requestId: "r" } };
  assert.ok(embedComposerMessage(ok));
  assert.equal(embedComposerMessage({ ...ok, extra: 1 }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, version: 2 } }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, ucToken: "x" } }), null);
  assert.equal(embedComposerMessage({ ...ok, payload: { ...ok.payload, slot: "" } }), null);
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-ready", payload: ok.payload }), null);
  assert.equal(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { ...commit(), version: 1, slot: "s", skillIds: ["x"] } }), null);
  assert.ok(embedComposerMessage({ type: "nucleagent:embed-commit", payload: { ...commit(), version: 1, slot: "s", skillIds: ["4"] } }));
});

test("full sequence: default model, clientRequestId generated before commit and passed to create", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "回复OK" });
    const ack = h.sent.at(-1)!;
    assert.deepEqual(ack.payload, { version: 1, slot: "s1", requestId: "r1", accepted: true, clientRequestId: "crid-1", model: DEFAULT });
    await h.deliver("commit", commit());
    assert.deepEqual(h.types(), ["ready", "credential-ack", "intent-ack", "commit-accepted", "result"]);
    assert.deepEqual(h.creates, [{ clientRequestId: "crid-1", input: "回复OK", model: DEFAULT, attachmentIds: [], skillIds: [], toolIds: [] }]);
    assert.deepEqual(h.sent.at(-1)!.payload, { version: 1, slot: "s1", requestId: "r1", clientRequestId: "crid-1", status: "created", conversationId: "1627" });
    assert.deepEqual(h.routes, [1627]);
    assert.equal(token.getAccessToken(), "jwt");
    assert.match([...h.storage.keys()][0], /^nucleagent:embed-request:v7:/);
    assert.doesNotMatch([...h.storage.values()].join(), /good|jwt/);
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

test("slot mismatch is dropped", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x", slot: "other" });
    await h.deliver("commit", { ...commit(), slot: "other" });
    assert.deepEqual(h.types(), ["ready", "credential-ack"]);
    assert.equal(h.creates.length, 0);
  });
});

test("no credential-ack → intent and commit rejected", async () => {
  await embedded(async (h) => {
    await h.deliver("init", { hostOrigin: HOST, requestId: "r0" });
    await h.deliver("credential", { requestId: "r0", ucToken: "bad" });
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit());
    assert.deepEqual(h.types(), ["ready"]);
    assert.equal(h.creates.length, 0);
  });
});

test("commit without our intent-ack or with a foreign clientRequestId is ignored", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("commit", commit());
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit({ clientRequestId: "host-made" }));
    assert.equal(h.creates.length, 0);
  });
});

test("same requestId committed twice (sequential and concurrent) creates once", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h0: CommitRequest[] = [];
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit());
    await h.deliver("commit", commit());
    release();
    await settle();
    await h.deliver("commit", commit());
    assert.equal(h0.length, 1);
    assert.deepEqual(h.types().filter((t) => t === "result").length, 2);
  }, { create: async (request) => { await gate; h0.push(request); return 1627; } });
});

test("unknown outcome goes to lookup with the same id and never re-creates", async () => {
  const lookups: ClientRequestLookup["status"][] = ["unknown", "pending", "created"];
  let creates = 0;
  const h1: string[] = [];
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit());
    assert.deepEqual(h.sent.at(-1)!.payload.status, "unknown");
    await h.deliver("commit", commit());
    assert.deepEqual(h.sent.at(-1)!.payload.status, "pending");
    await h.deliver("commit", commit());
    assert.deepEqual(h.sent.at(-1)!.payload.status, "created");
    assert.equal(creates, 1);
    assert.deepEqual(h1, ["crid-1", "crid-1", "crid-1"]);
  }, {
    create: async () => { creates++; throw Object.assign(new Error("timeout"), { response: { status: 504 } }); },
    lookup: async (_op, id) => { h1.push(id); const status = lookups.shift()!; return { status, clientRequestId: id, ...(status === "created" ? { conversationId: 1627 } : {}) }; },
  });
});

test("iframe reload after send: persisted id is reused and only looked up", async () => {
  const storage = new Map<string, string>();
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit());
  }, { create: () => new Promise(() => undefined) }, { storage });
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    assert.equal(h.sent.at(-1)!.payload.clientRequestId, "crid-1");
    await h.deliver("commit", commit());
    assert.equal(h.creates.length, 0);
    assert.deepEqual(h.lookups, ["crid-1"]);
    assert.equal(h.sent.at(-1)!.type, "nucleagent:embed-result");
  }, {}, { storage });
});

test("definite 4xx is a failed result; 409 conflict is not retried", async () => {
  let conflicts = 0;
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    await h.deliver("commit", commit());
    await h.deliver("commit", commit());
    assert.deepEqual(h.sent.at(-1)!.payload, { version: 1, slot: "s1", requestId: "r1", clientRequestId: "crid-1", status: "failed", code: "client_request_conflict" });
    assert.equal(conflicts, 1);
    assert.deepEqual(h.lookups, []);
  }, { create: async () => { conflicts++; throw { response: { status: 409, data: { code: "client_request_conflict" } } }; } });
});

test("default model missing from catalogue fails without substitution", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x" });
    assert.deepEqual(h.sent.at(-1)!.payload, { version: 1, slot: "s1", requestId: "r1", status: "failed", code: "MODEL_UNAVAILABLE" });
    assert.equal(h.storage.size, 0);
  }, { chatModels: async () => [{ providerId: 9, model: "other" }] });
});

test("explicit model wins; media commit passes generation through", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("intent", { requestId: "r1", input: "x", model: { providerId: 9, model: "other" } });
    assert.deepEqual(h.sent.at(-1)!.payload.model, { providerId: 9, model: "other" });
    await h.deliver("intent", { requestId: "r2", input: "cat", generation: "image" });
    assert.deepEqual(h.sent.at(-1)!.payload.model, { providerId: 3, model: "img" });
    await h.deliver("commit", commit({ requestId: "r2", clientRequestId: "crid-2", input: "cat", generation: "image", model: { providerId: 3, model: "img" } }));
    assert.deepEqual(h.creates[0], { clientRequestId: "crid-2", input: "cat", generation: "image", model: { providerId: 3, model: "img" }, attachmentIds: [], skillIds: [], toolIds: [] });
  });
});

test("re-init with a new slot drops the session (credential required again)", async () => {
  await embedded(async (h) => {
    await handshake(h);
    await h.deliver("init", { hostOrigin: HOST, requestId: "r9", slot: "s2" });
    await h.deliver("intent", { requestId: "r1", input: "x", slot: "s2" });
    assert.deepEqual(h.types(), ["ready", "credential-ack", "ready"]);
  });
});

test("clientRequestId is passed through to conversation and media create bodies", () => {
  const base = { clientRequestId: "c", input: "hi", model: DEFAULT, attachmentIds: [], skillIds: [], toolIds: [] };
  assert.deepEqual(conversationBody(base), { clientRequestId: "c", mode: "a2a_agent", input: "hi", providerId: 1, model: DEFAULT.model });
  assert.deepEqual(conversationBody({ ...base, attachmentIds: ["f"], skillIds: [4], toolIds: [5] }).attachments, [{ fileId: "f" }]);
  assert.deepEqual(mediaBody({ ...base, generation: "image", model: { providerId: 3, model: "img" } }, { aspect: "1:1" }),
    { clientRequestId: "c", kind: "image", providerId: 3, model: "img", prompt: "hi", conversationId: 0, aspect: "1:1" });
});
