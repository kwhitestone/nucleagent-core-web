import { isCancel } from "axios";
import { getPlatformRuntime } from "../../../contracts/platform-runtime.ts";

export type ClientRequestStatus = "pending" | "created" | "failed" | "not_found" | "unknown";
export type ClientRequestOperation = "conversation" | "media";
export interface ClientRequestLookup {
  status: ClientRequestStatus;
  clientRequestId: string;
  conversationId?: number;
  generationId?: number;
  generationIds?: number[];
  errorCode?: string;
}

const positiveID = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

export async function lookupClientRequest(
  operation: ClientRequestOperation,
  clientRequestId: string,
  signal?: AbortSignal,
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
    const response = await runtime.http.get(`/api/v1/addons/conversation/requests/${operation}/${encodeURIComponent(clientRequestId)}`, { signal });
    assertSession();
    if (response.status !== 200 || response.data?.code !== 0) return unknown;
    const data = response.data?.data;
    if (!data || data.clientRequestId !== clientRequestId || !["pending", "created", "failed", "not_found", "unknown"].includes(data.status)) return unknown;
    if (data.status === "created" && !positiveID(operation === "conversation" ? data.conversationId : data.generationId)) return unknown;
    return {
      status: data.status,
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
