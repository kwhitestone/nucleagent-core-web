import { isCancel } from "axios";
import { getPlatformRuntime } from "../../../contracts/platform-runtime.ts";

export type ClientRequestStatus = "pending" | "created" | "failed" | "not_found" | "absent" | "unknown";
export type ClientRequestOperation = "conversation" | "media";
export interface ClientRequestLookup {
  status: ClientRequestStatus;
  clientRequestId: string;
  conversationId?: number;
  generationId?: number;
  generationIds?: number[];
  errorCode?: string;
  kind?: "chat" | "image" | "video";
  /** Ed25519 compact JWS for the caller (st=created|absent); receiptError says why it is missing. */
  receipt?: string;
  receiptError?: string;
}

const positiveID = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

export function lookupClientRequest(operation: ClientRequestOperation, clientRequestId: string, signal?: AbortSignal): Promise<ClientRequestLookup> {
  return clientRequestCall(clientRequestId, signal, (runtime) =>
    runtime.http.get(`/api/v1/addons/conversation/requests/${operation}/${encodeURIComponent(clientRequestId)}`, { signal }), operation);
}

/** Seal: tombstones the caller's rid when nothing exists (absent + receipt); never creates. */
export function sealClientRequest(clientRequestId: string, kind: "chat" | "image" | "video", signal?: AbortSignal): Promise<ClientRequestLookup> {
  return clientRequestCall(clientRequestId, signal, (runtime) =>
    runtime.http.post(`/api/v1/addons/conversation/requests/${encodeURIComponent(clientRequestId)}/seal`, { kind }, { signal }));
}

async function clientRequestCall(
  clientRequestId: string,
  signal: AbortSignal | undefined,
  call: (runtime: ReturnType<typeof getPlatformRuntime>) => Promise<{ status: number; data?: { code?: number; data?: Record<string, unknown> } }>,
  operation?: ClientRequestOperation,
): Promise<ClientRequestLookup> {
  const runtime = getPlatformRuntime();
  const sessionVersion = runtime.getSessionVersion();
  const unknown: ClientRequestLookup = { status: "unknown", clientRequestId };
  const assertSession = () => {
    if (signal?.aborted || getPlatformRuntime() !== runtime || runtime.getSessionVersion() !== sessionVersion) {
      throw new DOMException("Session changed or request cancelled", "AbortError");
    }
  };
  assertSession();
  try {
    const response = await call(runtime);
    assertSession();
    if (response.status !== 200 || response.data?.code !== 0) return unknown;
    const data = response.data?.data as Record<string, any> | undefined;
    if (!data || data.clientRequestId !== clientRequestId || !["pending", "created", "failed", "not_found", "absent", "unknown"].includes(data.status)) return unknown;
    if (data.status === "created" && !positiveID(operation === "media" ? data.generationId : data.conversationId ?? data.generationId)) return unknown;
    return {
      status: data.status,
      ...(["chat", "image", "video"].includes(data.kind) ? { kind: data.kind } : {}),
      ...(typeof data.receipt === "string" && data.receipt ? { receipt: data.receipt } : {}),
      ...(typeof data.receiptError === "string" && data.receiptError ? { receiptError: data.receiptError } : {}),
      clientRequestId,
      ...(positiveID(data.conversationId) ? { conversationId: data.conversationId } : {}),
      ...(positiveID(data.generationId) ? { generationId: data.generationId } : {}),
      ...(Array.isArray(data.generationIds) && data.generationIds.every(positiveID) ? { generationIds: data.generationIds } : {}),
      ...(typeof data.errorCode === "string" ? { errorCode: data.errorCode } : {}),
    };
  } catch (error) {
    assertSession();
    if (isCancel(error) || (error instanceof Error && error.name === "AbortError")) throw error;
    return unknown;
  }
}
