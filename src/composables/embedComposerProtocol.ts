/**
 * MUYU-582 V7 `#/embed/composer` host protocol (WD/design/v7/NUC-CONTRACT.md):
 * init → ready → credential → credential-ack → intent → intent-ack → commit → commit-accepted → result|failure.
 *
 * Separate from the legacy `agentia:embed-*` handshake (useEmbedHostHandshake), which stays unchanged;
 * it reuses that module's exact-origin parsing and portal credential exchange.
 * Malformed, wrong-origin, wrong-source, wrong-slot and unauthenticated messages are dropped silently.
 *
 * Deviation agreed for Agentia alignment (D6): intent-ack additionally carries the Nuc-generated
 * `clientRequestId` and resolved `model`; the host must echo both in commit.
 */
import { allowedHostOrigins, exchange } from "./useEmbedHostHandshake.ts";
import { EMBED_DEFAULT_MODEL } from "./embedComposerContract.ts";
import { setAccessToken } from "../utils/token.ts";
import { emitSessionChange } from "../contracts/platform-runtime.ts";
import type { ClientRequestLookup, ClientRequestOperation } from "../addons/conversation/api/clientRequest.ts";

/** Flip only after the protocol tests pass (contract gate). */
export const EMBED_COMPOSER_RELEASED = true;
export const EMBED_COMPOSER_HASH = "#/embed/composer";

type Model = { providerId: number; model: string };
type Generation = "image" | "video";
export interface CommitRequest {
  clientRequestId: string; input: string; generation?: Generation; model: Model;
  attachmentIds: string[]; skillIds: number[]; toolIds: number[];
}
export interface EmbedComposerDeps {
  /** Chat catalogue (null/throw = unavailable). */
  chatModels(): Promise<Model[] | null>;
  mediaModels(kind: Generation): Promise<Model[]>;
  /** Returns the created conversation id. Throws the transport error unchanged. */
  create(request: CommitRequest): Promise<number>;
  lookup(operation: ClientRequestOperation, clientRequestId: string): Promise<ClientRequestLookup>;
  navigate(conversationId: number): void;
  storage: Pick<Storage, "getItem" | "setItem">;
  exchange?: (credential: string) => Promise<string | null>;
  uuid?: () => string;
}

/** Commit → existing create bodies; clientRequestId always present, optional lists omitted when empty. */
export function conversationBody({ clientRequestId, input, model, attachmentIds, skillIds, toolIds }: CommitRequest) {
  return {
    clientRequestId, mode: "a2a_agent" as const, input, ...model,
    ...(attachmentIds.length ? { attachments: attachmentIds.map((fileId) => ({ fileId })) } : {}),
    ...(skillIds.length ? { skillIds } : {}),
    ...(toolIds.length ? { toolIds } : {}),
  };
}
export function mediaBody({ clientRequestId, input, generation, model }: CommitRequest, params: Record<string, string | number>) {
  return { clientRequestId, kind: generation!, ...model, prompt: input, conversationId: 0, ...params };
}

const MAX_ID = 200;
const MAX_INPUT = 20000;
const PREFIX = "nucleagent:embed-";
const KEYS: Record<string, string[]> = {
  init: ["version", "slot", "hostOrigin", "requestId"],
  credential: ["version", "slot", "requestId", "ucToken"],
  intent: ["version", "slot", "requestId", "input", "generation", "model"],
  commit: ["version", "slot", "requestId", "clientRequestId", "input", "generation", "model", "attachmentIds", "skillIds", "toolIds"],
};

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID && value.trim() === value;
const model = (value: unknown): Model | null =>
  plain(value) && Object.keys(value).length === 2 && Number.isSafeInteger(value.providerId) && Number(value.providerId) > 0 && id(value.model)
    ? { providerId: Number(value.providerId), model: value.model as string } : null;
const sameModel = (a: Model) => (b: Model) => a.providerId === b.providerId && a.model === b.model;

/** Strict parse: exact top-level keys, known type, payload keys within the schema, version 1. */
export function embedComposerMessage(data: unknown): { kind: string; payload: Record<string, unknown> } | null {
  if (!plain(data) || Object.keys(data).length !== 2 || typeof data.type !== "string" || !plain(data.payload)) return null;
  if (!data.type.startsWith(PREFIX)) return null;
  const kind = data.type.slice(PREFIX.length);
  const payload = data.payload;
  const allowed = KEYS[kind];
  if (!allowed || Object.keys(payload).some((key) => !allowed.includes(key))) return null;
  if (payload.version !== 1 || !id(payload.slot) || !id(payload.requestId)) return null;
  if (kind === "init" && (typeof payload.hostOrigin !== "string")) return null;
  if (kind === "credential" && (typeof payload.ucToken !== "string" || !payload.ucToken)) return null;
  if (kind === "intent" || kind === "commit") {
    if (typeof payload.input !== "string" || !payload.input.trim() || [...payload.input].length > MAX_INPUT) return null;
    if (payload.generation !== undefined && payload.generation !== "image" && payload.generation !== "video") return null;
    if (payload.model !== undefined && !model(payload.model)) return null;
  }
  if (kind === "commit") {
    if (!id(payload.clientRequestId) || !model(payload.model)) return null;
    const lists = [payload.attachmentIds, payload.skillIds, payload.toolIds];
    if (!lists.every((list) => Array.isArray(list) && list.length <= 50 && list.every(id))) return null;
    if (![payload.skillIds, payload.toolIds].every((list) => (list as string[]).every((v) => /^[1-9][0-9]{0,15}$/.test(v)))) return null;
  }
  return { kind, payload };
}

type Record_ = { clientRequestId: string; model: Model; committed: boolean };
const recordKey = (origin: string, slot: string, requestId: string) =>
  `nucleagent:embed-request:v7:${encodeURIComponent(origin)}:${encodeURIComponent(slot)}:${encodeURIComponent(requestId)}`;

/** 4xx (except 408/429) is a definite rejection; anything else is an unknown outcome. */
function definiteFailure(error: unknown): string | null {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } })?.response;
  const status = response?.status ?? 0;
  if (status < 400 || status >= 500 || status === 408 || status === 429) return null;
  return typeof response?.data?.code === "string" ? response.data.code : `HTTP_${status}`;
}

export function installEmbedComposerProtocol(configured: string | undefined, deps: EmbedComposerDeps): () => void {
  if (!EMBED_COMPOSER_RELEASED || typeof window === "undefined" || window.parent === window) return () => undefined;
  const allowed = allowedHostOrigins(configured);
  if (!allowed.size) return () => undefined;
  const swap = deps.exchange ?? exchange;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());

  let slot: string | null = null;
  let hostOrigin: string | null = null;
  let authenticated = false;
  let generation = 0;
  let disposed = false;
  // requestId → last terminal/accepted reply, so a repeated commit never creates twice.
  const replies = new Map<string, { type: string; payload: Record<string, unknown> }>();
  const inFlight = new Set<string>();

  const reply = (type: string, payload: Record<string, unknown>) => {
    if (!hostOrigin || !slot) return;
    window.parent.postMessage({ type: PREFIX + type, payload: { version: 1, slot, ...payload } }, hostOrigin);
  };
  const load = (requestId: string): Record_ | null => {
    try { return JSON.parse(deps.storage.getItem(recordKey(hostOrigin!, slot!, requestId)) ?? "null") as Record_ | null; } catch { return null; }
  };
  const save = (requestId: string, record: Record_) => deps.storage.setItem(recordKey(hostOrigin!, slot!, requestId), JSON.stringify(record));
  const live = (gen: number) => !disposed && gen === generation;

  // created/failed/not_found are terminal and cached; pending/unknown are re-looked-up on the next commit.
  const settle = (requestId: string, lookup: ClientRequestLookup) => {
    const base = { requestId, clientRequestId: lookup.clientRequestId };
    if (lookup.status === "pending") { reply("commit-accepted", { ...base, status: "pending" }); return; }
    const created = lookup.status === "created" && lookup.conversationId;
    const status = lookup.status === "created" && !created ? "unknown" : lookup.status;
    const message = created
      ? { type: "result", payload: { ...base, status: "created", conversationId: String(lookup.conversationId), ...(lookup.generationId ? { generationId: String(lookup.generationId) } : {}) } }
      : { type: "failure", payload: { ...base, status, code: lookup.errorCode ?? status.toUpperCase() } };
    if (status !== "unknown") replies.set(requestId, message);
    reply(message.type, message.payload);
    if (created) deps.navigate(lookup.conversationId!);
  };

  const reconcile = async (requestId: string, operation: ClientRequestOperation, clientRequestId: string, gen: number) => {
    let lookup: ClientRequestLookup;
    try { lookup = await deps.lookup(operation, clientRequestId); } catch { lookup = { status: "unknown", clientRequestId }; }
    if (live(gen)) settle(requestId, lookup);
  };

  const onIntent = async (payload: Record<string, unknown>, gen: number) => {
    const requestId = payload.requestId as string;
    const kind = payload.generation as Generation | undefined;
    const requested = model(payload.model);
    let resolved: Model | null = null;
    try {
      const catalogue = kind ? await deps.mediaModels(kind) : await deps.chatModels();
      const wanted = requested ?? (kind ? null : EMBED_DEFAULT_MODEL);
      resolved = wanted && catalogue?.some(sameModel(wanted)) ? wanted : (kind && !requested ? catalogue?.[0] ?? null : null);
    } catch { resolved = null; }
    if (!live(gen)) return;
    // No silent substitution: a missing default/explicit model is a failure.
    if (!resolved) { reply("failure", { requestId, status: "failed", code: "MODEL_UNAVAILABLE" }); return; }
    const existing = load(requestId);
    const record: Record_ = existing ?? { clientRequestId: uuid(), model: resolved, committed: false };
    if (!existing) save(requestId, record);
    reply("intent-ack", { requestId, accepted: true, clientRequestId: record.clientRequestId, model: record.committed ? record.model : resolved });
  };

  const onCommit = async (payload: Record<string, unknown>, gen: number) => {
    const requestId = payload.requestId as string;
    const record = load(requestId);
    // Commit must follow our intent-ack and echo its key.
    if (!record || record.clientRequestId !== payload.clientRequestId) return;
    const kind = payload.generation as Generation | undefined;
    const operation: ClientRequestOperation = kind ? "media" : "conversation";
    const done = replies.get(requestId);
    if (done) { reply(done.type, done.payload); return; }
    if (inFlight.has(requestId)) return;
    if (record.committed) {
      // Already sent before (e.g. iframe reload): outcome unknown → lookup only, same id, never re-create.
      inFlight.add(requestId);
      await reconcile(requestId, operation, record.clientRequestId, gen);
      inFlight.delete(requestId);
      return;
    }
    const chosen = model(payload.model)!;
    let available = false;
    try { available = (kind ? await deps.mediaModels(kind) : await deps.chatModels())?.some(sameModel(chosen)) ?? false; } catch { available = false; }
    // Re-check after the await: a concurrent commit may have sent or finished meanwhile.
    if (!live(gen) || inFlight.has(requestId) || replies.has(requestId) || load(requestId)?.committed) return;
    if (kind && (payload.attachmentIds as string[]).length) available = false; // media create is text-only
    if (!available) { reply("failure", { requestId, clientRequestId: record.clientRequestId, status: "failed", code: "MODEL_UNAVAILABLE" }); return; }
    inFlight.add(requestId);
    save(requestId, { ...record, model: chosen, committed: true });
    reply("commit-accepted", { requestId, clientRequestId: record.clientRequestId, status: "pending" });
    try {
      const conversationId = await deps.create({
        clientRequestId: record.clientRequestId, input: payload.input as string, ...(kind ? { generation: kind } : {}), model: chosen,
        attachmentIds: payload.attachmentIds as string[], skillIds: (payload.skillIds as string[]).map(Number), toolIds: (payload.toolIds as string[]).map(Number),
      });
      if (live(gen)) settle(requestId, { status: Number.isSafeInteger(conversationId) && conversationId > 0 ? "created" : "unknown", clientRequestId: record.clientRequestId, conversationId });
    } catch (error) {
      const code = definiteFailure(error);
      if (!live(gen)) return;
      if (code) settle(requestId, { status: "failed", clientRequestId: record.clientRequestId, errorCode: code });
      else await reconcile(requestId, operation, record.clientRequestId, gen);
    } finally {
      inFlight.delete(requestId);
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !allowed.has(event.origin)) return;
    const message = embedComposerMessage(event.data);
    if (!message) return;
    const { kind, payload } = message;
    if (kind === "init") {
      if (payload.hostOrigin !== event.origin) return;
      if (slot !== payload.slot || hostOrigin !== event.origin) {
        generation++;
        authenticated = false;
        replies.clear();
        inFlight.clear();
      }
      slot = payload.slot as string;
      hostOrigin = event.origin;
      reply("ready", { requestId: payload.requestId, capabilities: { composer: true, nativeComposer: true, idempotencyLookup: true } });
      return;
    }
    if (payload.slot !== slot || event.origin !== hostOrigin) return;
    if (kind === "credential") {
      const gen = ++generation;
      const requestId = payload.requestId;
      authenticated = false;
      // The closure keeps only requestId; the credential passes through as an argument (handshake discipline).
      void swap(payload.ucToken as string).then((accessToken) => {
        if (!live(gen) || !accessToken) return;
        setAccessToken(accessToken);
        emitSessionChange(true);
        authenticated = true;
        reply("credential-ack", { requestId, authenticated: true });
      });
      return;
    }
    if (!authenticated) return;
    if (kind === "intent") void onIntent(payload, generation);
    else if (kind === "commit") void onCommit(payload, generation);
  };

  window.addEventListener("message", onMessage);
  return () => {
    disposed = true;
    window.removeEventListener("message", onMessage);
  };
}
