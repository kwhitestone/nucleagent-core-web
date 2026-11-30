/**
 * MUYU-582 V7 `#/embed/composer` host protocol, contract v2 (WD/design/v7/NUC-CONTRACT.md):
 *
 *   host → Nuc: init, credential, commit, abort, resolve, viewport, focus, prefill (v3), context-chips (v3)
 *   Nuc → host: ready, credential-ack, intent, result, failure, resolved, layout, model, prefill-ack (v3), context-chips-ack (v3)
 *
 * The native Composer runs inside the iframe; on send Nuc posts `intent` and creates nothing until
 * the host answers `commit` (after its engine task exists) echoing requestId + clientRequestId.
 * `abort` before commit keeps the draft. A committed request is never created twice: a repeated
 * commit, an unknown outcome or a reload only looks up. `resolve` is lookup-only, or seal (tombstone)
 * when asked; `failed` is reported only for a sealed request (absent receipt), otherwise `unknown`.
 *
 * Separate from the legacy `agentia:embed-*` handshake (useEmbedHostHandshake), which stays unchanged;
 * it reuses that module's exact-origin parsing and portal credential exchange.
 * Malformed, wrong-origin, wrong-source, wrong-slot and unauthenticated messages are dropped silently.
 */
import { allowedHostOrigins, exchange } from "./useEmbedHostHandshake.ts";
import { clearAccessToken, getAccessToken, setAccessToken } from "../utils/token.ts";
import { emitSessionChange } from "../contracts/platform-runtime.ts";
import type { ClientRequestLookup, ClientRequestOperation } from "../addons/conversation/api/clientRequest.ts";

/** Flip only after the protocol tests pass (contract gate). */
export const EMBED_COMPOSER_RELEASED = true;

export type Kind = "chat" | "image" | "video";
type Model = { providerId: number; model: string };
type Created = { conversationId?: number; generationId?: number };
export interface Submission {
  kind: Kind;
  operation: ClientRequestOperation;
  title: string;
  counts: { attachments: number; skills: number; tools: number };
  model: Model;
  /** Creates with the native body plus clientRequestId; throws the transport error unchanged. */
  run(clientRequestId: string): Promise<Created>;
}
export interface EmbedComposerDeps {
  lookup(operation: ClientRequestOperation, clientRequestId: string): Promise<ClientRequestLookup>;
  seal(clientRequestId: string, kind: Kind): Promise<ClientRequestLookup>;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  exchange?: (credential: string) => Promise<string | null>;
  uuid?: () => string;
  delay?: (ms: number) => Promise<void>;
}
export type ContextChip = { kind: "employee" | "knowledge" | "connector"; id: string; label: string };
export interface ChannelState { authenticated: boolean; hostOrigin: string | null; slot: string | null; userId: string | null; awaiting: boolean; chips: ContextChip[] }
/** Writes host text into the draft (never sends or focuses); returns an error code or null when applied. */
export type PrefillListener = (text: string, mode: "replace" | "append") => string | null;
/** v3 limits (NUC-CONTRACT-v3 §2), in code points. */
export const PREFILL_MAX = 4000;
const CHIPS_MAX = 10;
const CHIP_LABEL_MAX = 40;
// Lookup retries after create while the receipt is not signed yet: 3s in total (575 V10 request 1, option a).
const RECEIPT_WAITS = [250, 500, 1000, 1250];

/** Host said no before commit (engine refused): nothing was sent, the draft stays. */
export class EmbedAbortError extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; this.name = "EmbedAbortError"; }
}
/** Outcome unconfirmed: the composer stays locked until the host resolves it; never resent with a new id. */
export class EmbedUnknownError extends Error { constructor() { super("unknown"); this.name = "EmbedUnknownError"; } }

const MAX_ID = 200;
const PREFIX = "nucleagent:embed-";
const RID = /^[A-Za-z0-9_-]{16,64}$/;
const KEYS: Record<string, string[]> = {
  init: ["version", "slot", "hostOrigin", "requestId"],
  credential: ["version", "slot", "requestId", "ucToken"],
  commit: ["version", "slot", "requestId", "clientRequestId", "taskId"],
  abort: ["version", "slot", "requestId", "clientRequestId", "reason"],
  resolve: ["version", "slot", "requestId", "clientRequestId", "seal"],
  viewport: ["version", "slot", "layout", "maxMenuHeight", "safeArea"],
  focus: ["version", "slot"],
};
const V3_KEYS: Record<string, string[]> = {
  prefill: ["version", "slot", "requestId", "text", "mode"],
  "context-chips": ["version", "slot", "requestId", "chips"],
};
const CHIP_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const codepoints = (value: string) => [...value].length;

/** layoutV4 safe area (implementation-a/BOUNDARY-FROZEN.md §2): exactly top/bottom/left/right/seq, finite, ordered, seq ≥ 1. */
export function validSafeArea(value: unknown): value is { top: number; bottom: number; left: number; right: number; seq: number } {
  if (!plain(value) || Object.keys(value).sort().join() !== "bottom,left,right,seq,top") return false;
  if (!["top", "bottom", "left", "right"].every((k) => typeof value[k] === "number" && Math.abs(value[k] as number) <= 100000)) return false;
  return (value.bottom as number) > (value.top as number) && (value.right as number) > (value.left as number) && Number.isSafeInteger(value.seq) && (value.seq as number) >= 1;
}

/** v3 host requests are answered with a code instead of dropped, once the sender is the bound host (ids never echo text). */
export function embedV3Message(data: unknown): { kind: string; requestId: string | null; payload: Record<string, unknown>; code: string | null } | null {
  if (!plain(data) || Object.keys(data).length !== 2 || typeof data.type !== "string" || !plain(data.payload)) return null;
  const kind = data.type.slice(PREFIX.length);
  if (!data.type.startsWith(PREFIX) || !V3_KEYS[kind]) return null;
  const payload = data.payload;
  const requestId = RID.test(String(payload.requestId)) ? payload.requestId as string : null;
  if (kind === "prefill" ? !requestId : payload.requestId !== undefined && !requestId) return null;
  const code = (() => {
    if (Object.keys(payload).some((key) => !V3_KEYS[kind].includes(key)) || !id(payload.slot)) return "INVALID_PAYLOAD";
    if (payload.version !== 1) return "VERSION_UNSUPPORTED";
    if (kind === "prefill") {
      if (typeof payload.text !== "string") return "INVALID_PAYLOAD";
      if (payload.mode !== "replace" && payload.mode !== "append") return "INVALID_MODE";
      return codepoints(payload.text) > PREFILL_MAX ? "TEXT_TOO_LONG" : null;
    }
    const chips = payload.chips;
    if (!Array.isArray(chips)) return "INVALID_PAYLOAD";
    if (chips.length > CHIPS_MAX) return "TOO_MANY_CHIPS";
    for (const chip of chips) {
      if (!plain(chip) || Object.keys(chip).length !== 3 || typeof chip.label !== "string" || !chip.label.trim() || !CHIP_ID.test(String(chip.id))) return "INVALID_PAYLOAD";
      if (!["employee", "knowledge", "connector"].includes(chip.kind as string)) return "UNKNOWN_KIND";
      if (codepoints(chip.label) > CHIP_LABEL_MAX) return "LABEL_TOO_LONG";
    }
    return null;
  })();
  return { kind, requestId, payload, code };
}

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID && value.trim() === value;

/** Strict parse: exact top-level keys, known type, exact payload keys for the type, version 1. */
export function embedComposerMessage(data: unknown): { kind: string; payload: Record<string, unknown> } | null {
  if (!plain(data) || Object.keys(data).length !== 2 || typeof data.type !== "string" || !plain(data.payload)) return null;
  if (!data.type.startsWith(PREFIX)) return null;
  const kind = data.type.slice(PREFIX.length);
  const payload = data.payload;
  const allowed = KEYS[kind];
  if (!allowed || Object.keys(payload).some((key) => !allowed.includes(key))) return null;
  if (payload.version !== 1 || !id(payload.slot)) return null;
  if (!["viewport", "focus"].includes(kind) && !id(payload.requestId)) return null;
  if (kind === "init" && typeof payload.hostOrigin !== "string") return null;
  if (kind === "credential" && (typeof payload.ucToken !== "string" || !payload.ucToken)) return null;
  if (["commit", "abort", "resolve"].includes(kind) && (!RID.test(payload.requestId as string) || !RID.test(String(payload.clientRequestId)))) return null;
  if (kind === "commit" && !(Number.isSafeInteger(payload.taskId) && Number(payload.taskId) > 0)) return null;
  if (kind === "abort" && (!id(payload.reason) || !/^[A-Z_]{1,64}$/.test(payload.reason as string))) return null;
  if (kind === "resolve" && typeof payload.seal !== "boolean") return null;
  if (kind === "viewport" && (!["inline", "expanded", "fullscreen"].includes(payload.layout as string)
    || !(Number.isInteger(payload.maxMenuHeight) && Number(payload.maxMenuHeight) >= 120 && Number(payload.maxMenuHeight) <= 900)
    || (payload.safeArea !== undefined && !validSafeArea(payload.safeArea)))) return null;
  return { kind, payload };
}

/** Nuc user id from the in-memory JWT (`userId` claim); drafts are keyed by it. */
export function tokenUserId(token = getAccessToken()): string | null {
  try {
    const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { userId?: unknown };
    return Number.isSafeInteger(claims.userId) && Number(claims.userId) > 0 ? String(claims.userId) : null;
  } catch { return null; }
}

type Record_ = { clientRequestId: string; kind: Kind; operation: ClientRequestOperation; committed: boolean };
const recordKey = (origin: string, slot: string, requestId: string) =>
  `nucleagent:embed-request:v8:${encodeURIComponent(origin)}:${encodeURIComponent(slot)}:${encodeURIComponent(requestId)}`;

/** 4xx (except 408/429) is a definite rejection; anything else is an unknown outcome. */
function definiteFailure(error: unknown): string | null {
  const e = error as { status?: number; code?: unknown; response?: { status?: number; data?: { code?: unknown } } };
  const status = e?.response?.status ?? e?.status ?? 0;
  if (status < 400 || status >= 500 || status === 408 || status === 429) return null;
  const code = e?.response?.data?.code ?? e?.code;
  return typeof code === "string" && code ? code : `HTTP_${status}`;
}

type Pending = { requestId: string; submission: Submission; resolve(value: Created): void; reject(error: Error): void; running: boolean };
type HostListener = (kind: "viewport" | "focus", payload: Record<string, unknown>) => void;

/** The iframe-side channel the native composer talks to (one per document). */
export function createEmbedComposerChannel(configured: string | undefined, deps: EmbedComposerDeps) {
  const allowed = allowedHostOrigins(configured);
  const swap = deps.exchange ?? exchange;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const state: ChannelState = { authenticated: false, hostOrigin: null, slot: null, userId: null, awaiting: false, chips: [] };
  const listeners = new Set<() => void>();
  const hostListeners = new Set<HostListener>();
  let generation = 0;
  let pending: Pending | null = null;
  let prefill: PrefillListener | null = null;
  // Prefills that arrived before the composer mounted; applied in order once it listens (the later one wins).
  let queued: Array<{ requestId: string; text: string; mode: "replace" | "append" }> = [];
  const applied = new Set<string>();
  // requestIds whose outcome is unknown: sending stays locked until resolve/commit settles them.
  const unsettled = new Set<string>();
  // UNKNOWN sends stay unsettled (never handed back to the editable draft): created resolves them, a sealed absent hands
  // the text back once (BOUNDARY-FROZEN.md §5).
  const held = new Map<string, Pending>();
  const settleHeld = (requestId: string, lookup: ClientRequestLookup | null) => {
    const h = held.get(requestId);
    if (!h) return;
    held.delete(requestId);
    if (lookup) h.resolve({ conversationId: lookup.conversationId, generationId: lookup.generationId });
    else h.reject(new EmbedAbortError("SEALED"));
  };

  const changed = () => { state.awaiting = !!pending || unsettled.size > 0; for (const listener of [...listeners]) listener(); };
  const post = (type: string, payload: Record<string, unknown>) => {
    if (!state.hostOrigin || !state.slot) return;
    window.parent.postMessage({ type: PREFIX + type, payload: { version: 1, slot: state.slot, ...payload } }, state.hostOrigin);
  };
  const load = (requestId: string): Record_ | null => {
    try { return JSON.parse(deps.storage.getItem(recordKey(state.hostOrigin!, state.slot!, requestId)) ?? "null") as Record_ | null; } catch { return null; }
  };
  const save = (requestId: string, record: Record_) => deps.storage.setItem(recordKey(state.hostOrigin!, state.slot!, requestId), JSON.stringify(record));
  const live = (gen: number) => gen === generation;
  const ids = (lookup: ClientRequestLookup) => ({
    ...(lookup.conversationId ? { conversationId: String(lookup.conversationId) } : {}),
    ...(lookup.generationId ? { generationId: String(lookup.generationId) } : {}),
  });
  const receipt = (lookup: ClientRequestLookup) => ({
    ...(lookup.receipt ? { receipt: lookup.receipt } : {}), ...(lookup.receiptError ? { receiptError: lookup.receiptError } : {}),
  });
  // A failed or still-running (pending) conversation/media task exists: for the host that is "created" (link it, never resend).
  // Core reports a just-created conversation as pending (executing) with its signed receipt (575 V10 request 1).
  const existing = (lookup: ClientRequestLookup) => ["created", "failed", "pending"].includes(lookup.status) && !!(lookup.conversationId || lookup.generationId);

  const lookupAny = async (requestId: string, clientRequestId: string): Promise<ClientRequestLookup> => {
    const record = load(requestId);
    const operations: ClientRequestOperation[] = record ? [record.operation] : ["conversation", "media"];
    let last: ClientRequestLookup = { status: "unknown", clientRequestId };
    for (const operation of operations) {
      try { last = await deps.lookup(operation, clientRequestId); } catch { return { status: "unknown", clientRequestId }; }
      if (last.status !== "not_found") return last;
    }
    return last;
  };

  /** Reports a settled lookup for a committed request as result (created) or failure (absent=failed, else unknown). */
  const report = (requestId: string, lookup: ClientRequestLookup) => {
    const base = { requestId, clientRequestId: lookup.clientRequestId };
    if (existing(lookup)) {
      unsettled.delete(requestId);
      settleHeld(requestId, lookup);
      post("result", { ...base, status: "created", ...ids(lookup), ...receipt(lookup) });
      return true;
    }
    if (lookup.status === "absent") {
      unsettled.delete(requestId);
      settleHeld(requestId, null);
      post("failure", { ...base, status: "failed", code: lookup.errorCode ?? "SEALED", ...receipt(lookup) });
      return false;
    }
    unsettled.add(requestId);
    post("failure", { ...base, status: "unknown", code: lookup.status === "pending" ? "PENDING" : "UNKNOWN" });
    return false;
  };

  const runCommit = async (current: Pending, record: Record_, gen: number) => {
    const { requestId, submission } = current;
    current.running = true;
    save(requestId, { ...record, committed: true });
    let created: Created | null = null;
    let failure: string | null = null;
    try { created = await submission.run(record.clientRequestId); } catch (error) { failure = definiteFailure(error); if (failure) current.reject(error as Error); }
    if (!live(gen)) return;
    pending = null;
    if (created && (created.conversationId || created.generationId)) {
      // Read-only lookup for the signed receipt; the resource already exists.
      const read = () => deps.lookup(record.operation, record.clientRequestId).catch((): ClientRequestLookup => ({ status: "unknown", clientRequestId: record.clientRequestId }));
      let lookup = await read();
      // Core's receiptError (no signer / identity) is final; anything else is retried briefly, lookup only.
      for (const ms of RECEIPT_WAITS) {
        if (!live(gen) || (existing(lookup) && (lookup.receipt || lookup.receiptError))) break;
        await delay(ms);
        lookup = await read();
      }
      if (!live(gen)) return;
      const ok = existing(lookup) ? lookup : { ...lookup, status: "created" as const, ...created, receiptError: lookup.receiptError ?? "receipt_lookup_failed", receipt: undefined };
      report(requestId, ok);
      current.resolve(created);
    } else if (failure) {
      // Definitely not created: seal so the host gets an absent receipt; a racing create is reported as is.
      let sealed: ClientRequestLookup;
      try { sealed = await deps.seal(record.clientRequestId, record.kind); } catch { sealed = { status: "unknown", clientRequestId: record.clientRequestId }; }
      if (!live(gen)) return;
      report(requestId, sealed.status === "absent" ? { ...sealed, errorCode: failure } : sealed);
    } else {
      const lookup = await lookupAny(requestId, record.clientRequestId);
      if (!live(gen)) return;
      if (report(requestId, lookup)) current.resolve({ conversationId: lookup.conversationId, generationId: lookup.generationId });
      else if (lookup.status === "absent") current.reject(new EmbedAbortError("SEALED"));
      else held.set(requestId, current);
    }
    changed();
  };

  const onCommit = async (payload: Record<string, unknown>, gen: number) => {
    const requestId = payload.requestId as string;
    const record = load(requestId);
    if (!record || record.clientRequestId !== payload.clientRequestId) return;
    if (pending?.requestId === requestId && !pending.running && !record.committed) return void runCommit(pending, record, gen);
    if (pending?.requestId === requestId) return; // in flight: the outcome will be posted once
    // Already committed (repeat, reload) or no live draft: lookup only, never create.
    const lookup = await lookupAny(requestId, record.clientRequestId);
    if (!live(gen)) return;
    if (!record.committed && lookup.status === "not_found") {
      // The draft is gone (iframe reloaded before commit): nothing was sent, so seal and say so.
      let sealed: ClientRequestLookup;
      try { sealed = await deps.seal(record.clientRequestId, record.kind); } catch { sealed = { status: "unknown", clientRequestId: record.clientRequestId }; }
      if (live(gen)) report(requestId, sealed.status === "absent" ? { ...sealed, errorCode: "DRAFT_LOST" } : sealed);
    } else report(requestId, lookup);
    changed();
  };

  const onResolve = async (payload: Record<string, unknown>, gen: number) => {
    const requestId = payload.requestId as string;
    const clientRequestId = payload.clientRequestId as string;
    if (pending?.requestId === requestId && pending.running) return; // the create in flight answers itself
    let lookup = await lookupAny(requestId, clientRequestId);
    if (payload.seal && lookup.status === "not_found") {
      try { lookup = await deps.seal(clientRequestId, load(requestId)?.kind ?? "chat"); } catch { lookup = { status: "unknown", clientRequestId }; }
    }
    if (!live(gen)) return;
    const status = existing(lookup) ? "created" : lookup.status === "pending" || lookup.status === "absent" ? lookup.status : "unknown";
    if (status === "created" || status === "absent") {
      unsettled.delete(requestId);
      settleHeld(requestId, status === "created" ? lookup : null);
      if (pending?.requestId === requestId) {
        if (status === "absent") pending.reject(new EmbedAbortError("SEALED"));
        else pending.resolve({ conversationId: lookup.conversationId, generationId: lookup.generationId });
        pending = null;
      }
    }
    post("resolved", { requestId, clientRequestId, status, ...(status === "created" ? ids(lookup) : {}), ...(status === "created" || status === "absent" ? receipt(lookup) : {}) });
    changed();
  };

  const onAbort = (payload: Record<string, unknown>) => {
    const requestId = payload.requestId as string;
    const record = load(requestId);
    if (!pending || pending.requestId !== requestId || pending.running || !record || record.committed || record.clientRequestId !== payload.clientRequestId) return;
    deps.storage.removeItem(recordKey(state.hostOrigin!, state.slot!, requestId));
    pending.reject(new EmbedAbortError(payload.reason as string));
    pending = null;
    changed();
  };

  const reset = () => {
    generation++;
    state.authenticated = false;
    state.userId = null;
    pending?.reject(new EmbedAbortError("SESSION_CHANGED"));
    pending = null;
    unsettled.clear();
    held.clear(); // another user's text is never handed back
    queued = [];
    applied.clear();
    state.chips = [];
  };

  const runPrefill = (requestId: string, text: string, mode: "replace" | "append") => {
    if (applied.has(requestId)) return post("prefill-ack", { requestId, status: "duplicate" });
    const code = prefill!(text, mode);
    if (code) return post("prefill-ack", { requestId, status: "rejected", code });
    applied.add(requestId);
    post("prefill-ack", { requestId, status: "applied" });
  };

  const onV3 = (event: MessageEvent, message: NonNullable<ReturnType<typeof embedV3Message>>) => {
    if (event.origin !== state.hostOrigin) return;
    const { kind, requestId, payload } = message;
    const code = message.code ?? (payload.slot !== state.slot ? "SLOT_MISMATCH" : !state.authenticated ? "NOT_AUTHENTICATED" : null);
    const ack = `${kind}-ack`;
    if (code) { if (requestId) post(ack, { requestId, status: "rejected", code }); return; }
    if (kind === "context-chips") {
      state.chips = (payload.chips as ContextChip[]).map(({ kind, id, label }) => ({ kind, id, label }));
      changed();
      if (requestId) post(ack, { requestId, status: "applied" });
      return;
    }
    if (prefill) runPrefill(requestId!, payload.text as string, payload.mode as "replace" | "append");
    else queued.push({ requestId: requestId!, text: payload.text as string, mode: payload.mode as "replace" | "append" });
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !allowed.has(event.origin)) return;
    const v3 = embedV3Message(event.data);
    if (v3) return onV3(event, v3);
    const message = embedComposerMessage(event.data);
    if (!message) return;
    const { kind, payload } = message;
    if (kind === "init") {
      if (payload.hostOrigin !== event.origin) return;
      if (state.slot !== payload.slot || state.hostOrigin !== event.origin) reset();
      state.slot = payload.slot as string;
      state.hostOrigin = event.origin;
      post("ready", { requestId: payload.requestId, capabilities: { composer: true, nativeComposer: true, idempotencyLookup: true, receipts: true, seal: true, prefill: true, contextChips: true, layoutV4: true } });
      changed();
      return;
    }
    if (payload.slot !== state.slot || event.origin !== state.hostOrigin) return;
    if (kind === "credential") {
      const gen = ++generation;
      const requestId = payload.requestId;
      state.authenticated = false;
      // The closure keeps only requestId; the credential passes through as an argument (handshake discipline).
      void swap(payload.ucToken as string).then((accessToken) => {
        if (!live(gen) || !accessToken) return;
        setAccessToken(accessToken);
        emitSessionChange(true);
        state.authenticated = true;
        state.userId = tokenUserId(accessToken);
        post("credential-ack", { requestId, authenticated: true });
        changed();
      });
      return;
    }
    if (!state.authenticated) return;
    if (kind === "commit") void onCommit(payload, generation);
    else if (kind === "abort") onAbort(payload);
    else if (kind === "resolve") void onResolve(payload, generation);
    else for (const listener of [...hostListeners]) listener(kind as "viewport" | "focus", payload);
  };

  return {
    state: state as Readonly<ChannelState>,
    onMessage,
    subscribe(listener: () => void) { listeners.add(listener); return () => void listeners.delete(listener); },
    onHost(listener: HostListener) { hostListeners.add(listener); return () => void hostListeners.delete(listener); },
    /** The mounted composer's draft writer; queued prefills are applied on registration. */
    onPrefill(listener: PrefillListener) {
      prefill = listener;
      const waiting = queued;
      queued = [];
      for (const item of waiting) runPrefill(item.requestId, item.text, item.mode);
      return () => { if (prefill === listener) prefill = null; };
    },
    post(type: "layout" | "model", payload: Record<string, unknown>) { post(type, payload); },
    /** Sends intent and resolves once the host committed and the request was created. */
    submit(submission: Submission): Promise<Created> {
      if (!state.authenticated || !state.slot) return Promise.reject(new EmbedAbortError("NOT_CONNECTED"));
      // Busy: this text was not sent, so it goes back to the draft (never queued or resent with a new id).
      if (pending || unsettled.size) return Promise.reject(new EmbedAbortError("BUSY"));
      // One id serves both roles, so the engine's stored requestId equals the receipt rid (D12).
      const requestId = uuid();
      save(requestId, { clientRequestId: requestId, kind: submission.kind, operation: submission.operation, committed: false });
      return new Promise<Created>((resolve, reject) => {
        pending = { requestId, submission, resolve, reject, running: false };
        changed();
        post("intent", {
          requestId, clientRequestId: requestId, title: [...submission.title].slice(0, 2000).join(""), kind: submission.kind,
          counts: submission.counts, model: submission.model,
        });
      });
    },
    /** Logout / account switch: forget the session (drafts are cleared by the caller). */
    revoke() { reset(); clearAccessToken(); changed(); },
  };
}

export type EmbedComposerChannel = ReturnType<typeof createEmbedComposerChannel>;

let installed: EmbedComposerChannel | null = null;
/** The document's channel once installed (null at top level, unreleased or unconfigured). */
export const embedComposerChannel = () => installed;

export function installEmbedComposerProtocol(configured: string | undefined, deps: EmbedComposerDeps): () => void {
  if (!EMBED_COMPOSER_RELEASED || typeof window === "undefined" || window.parent === window) return () => undefined;
  if (!allowedHostOrigins(configured).size) return () => undefined;
  const channel = createEmbedComposerChannel(configured, deps);
  installed = channel;
  window.addEventListener("message", channel.onMessage);
  return () => {
    window.removeEventListener("message", channel.onMessage);
    if (installed === channel) installed = null;
  };
}
