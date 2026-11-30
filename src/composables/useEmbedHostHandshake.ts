/**
 * 嵌入宿主（Agentia engine-web 的 NucleAgentPane）↔ core 子应用的最小握手与凭据通道。
 *
 * 宿主在 iframe load 后发 {type:"agentia:embed-init", payload:{conversationId}}，
 * core 必须回 {type:"nucleagent:ready", payload:{conversationId}}（同一 conversationId），
 * 否则宿主 15s 超时移除 iframe 并降级。ready 之后宿主才投递凭据——ready 是对端
 * 身份的最小证明，把凭据挂在 init 上等于发给一个还没自证的 frame。
 *
 *   agentia:embed-credential {conversationId, ucToken} → auth /portal/credential → 会话放行 → credential-ack
 *   agentia:embed-revoke     {conversationId, reason}  → 清内存 token + auth /logout
 *
 * 与主壳的 Remote Application 通道（useShellBridge）不是同一协议：宿主不推送会话、
 * 鉴权或路由意图，只需要确认子应用已接管，所以单独实现，不混入 shell 通道。
 *
 * 允许的宿主 origin 必须显式配置（VITE_EMBED_HOST_ORIGINS，逗号分隔）；
 * 未配置时握手关闭，不回任何消息。
 *
 * 凭据纪律：UC token 只以 postMessage payload + 函数参数形态存在，不进任何变量、
 * store、localStorage、日志或错误信息；换票响应与失败原因同样不得回传 token 片段。
 */

// Relative, extensioned imports: this module is covered by `node --test`, which
// resolves neither the `@/` alias nor extensionless specifiers.
import { clearAccessToken, getAccessToken, setAccessToken } from "../utils/token.ts";
import { emitSessionChange } from "../contracts/platform-runtime.ts";
import { configValue } from "../runtimeConfig.ts";

const MAX_CONVERSATION_ID = 200;
const MAX_START_INPUT = 2000;

export type EmbedStartRequest = { input: string; gen?: "image" | "video" };
export type StartEmbedConversation = (request: EmbedStartRequest, signal: AbortSignal) => Promise<string>;
// auth's portal handoff (UNI PR-7 → PR-5) and stock logout. The host's `ucToken`
// field name is a cross-team contract and stays; auth receives it as `credential`.
const CREDENTIAL_PATH = "/api/v1/addons/auth/portal/credential";
const REVOKE_PATH = "/api/v1/addons/auth/logout";

type HostMessage =
  | { kind: "init"; conversationId: string }
  | { kind: "credential"; conversationId: string; ucToken: string }
  | ({ kind: "start"; conversationId: string } & EmbedStartRequest)
  | { kind: "revoke"; conversationId: string };

function conversationId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CONVERSATION_ID) return null;
  return trimmed;
}

/** 解析宿主消息。形状不合法的一律丢弃，不回任何消息。 */
export function embedHostMessage(data: unknown): HostMessage | null {
  if (data === null || typeof data !== "object") return null;
  const message = data as {
    type?: unknown;
    payload?: { conversationId?: unknown; ucToken?: unknown; input?: unknown; gen?: unknown };
  };
  const id = conversationId(message.payload?.conversationId);
  if (!id) return null;
  switch (message.type) {
    case "agentia:embed-start": {
      const input = message.payload?.input;
      const gen = message.payload?.gen;
      if (!/^task-[A-Za-z0-9_-]+$/.test(id) || message.payload?.conversationId !== id) return null;
      if (typeof input !== "string" || !input.trim() || [...input].length > MAX_START_INPUT) return null;
      if (gen !== undefined && gen !== "image" && gen !== "video") return null;
      return { kind: "start", conversationId: id, input, ...(gen ? { gen } : {}) };
    }
    case "agentia:embed-init":
      return { kind: "init", conversationId: id };
    case "agentia:embed-credential": {
      const ucToken = message.payload?.ucToken;
      if (typeof ucToken !== "string" || !ucToken) return null;
      return { kind: "credential", conversationId: id, ucToken };
    }
    case "agentia:embed-revoke":
      return { kind: "revoke", conversationId: id };
    default:
      return null;
  }
}

/** 把配置里的宿主地址规整成精确 origin 集合；非法项丢弃，不回退到通配。 */
export function allowedHostOrigins(configured: string | undefined): Set<string> {
  const origins = new Set<string>();
  for (const entry of (configured ?? "").split(",")) {
    const value = entry.trim();
    if (!value) continue;
    try {
      origins.add(new URL(value).origin);
    } catch {
      // 配置错误的条目不放宽校验。
    }
  }
  return origins;
}

/**
 * auth 后端地址（与主壳同名变量）。这里不能复用 platform-api 的 axios 实例：
 * 凭据消息可能早于 addon 安装到达，且那个实例会给请求加 Authorization 并在
 * 嵌入态无 token 时直接 abort——换票请求恰恰是公开的、无 token 的。
 */
function authBackendBase(): string {
  return configValue("VITE_AUTH_BACKEND_URL");
}

// Cookie-only: auth keeps the refresh credential in its HttpOnly cookie and
// never returns it to this iframe origin; logout later revokes via that cookie.
const AUTH_HEADERS = { "Content-Type": "application/json", "X-Refresh-Cookie-Only": "1" };

/**
 * 把宿主递来的 portal 凭据交给 auth 换会话 JWT。成功返回 JWT，失败返回 null——
 * 失败细节不出函数，避免把响应体（可能含凭据回显）带进调用方的日志或 ack。
 */
export async function exchange(credential: string): Promise<string | null> {
  try {
    const response = await fetch(`${authBackendBase()}${CREDENTIAL_PATH}`, {
      method: "POST",
      credentials: "include",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ credential }),
    });
    if (!response.ok) return null;
    // 该端点回扁平 {accessToken, expiresAt}；core 其他 addon 用 {code,message,data}
    // 信封，所以两种都认，避免后端将来加信封时前端静默失效。
    const body = await response.json() as {
      accessToken?: unknown;
      data?: { accessToken?: unknown };
    };
    const token = body?.data?.accessToken ?? body?.accessToken;
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

/** 通知服务端撤销本会话族。fire-and-forget：前端已清 token，服务端失败不改变本地状态。 */
function revokeServerSession(token: string): void {
  if (!token) return;
  void fetch(`${authBackendBase()}${REVOKE_PATH}`, {
    method: "POST",
    credentials: "include",
    headers: { ...AUTH_HEADERS, Authorization: token },
    body: "{}",
    keepalive: true,
  }).catch(() => undefined);
}

/** 在 core 启动时调用一次（必须早于 iframe load，否则 init 会丢）。 */
export function installEmbedHostHandshake(
  configured: string | undefined = configValue("VITE_EMBED_HOST_ORIGINS"),
  startConversation?: StartEmbedConversation,
): () => void {
  if (typeof window === "undefined" || window.parent === window) return () => undefined;
  const allowed = allowedHostOrigins(configured);
  if (!allowed.size) return () => undefined;

  // 握手确认过的会话。凭据与撤销只对它生效，防跨会话投递。
  let embedded: string | null = null;
  let hostOrigin: string | null = null;
  let authenticated = false;
  let started = false;
  let generation = 0;
  let credentialAttempt = 0;
  let disposed = false;
  let startController: AbortController | undefined;
  let stopWatch = () => {};

  // 575 HOST-CONTRACT R2: report once that this handshaked /c/<id> rendered its first user message (DOM, not a timer).
  const watchRendered = (origin: string, id: string) => {
    stopWatch();
    const check = () => {
      if (window.location.hash.replace(/^#/, "").split("?")[0] !== `/c/${id}`) return;
      if (!document.querySelector(".atc-user-item, [data-message-role=user]")) return;
      stopWatch();
      reply(origin, "nucleagent:conversation-rendered", { conversationId: id });
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    stopWatch = () => { observer.disconnect(); stopWatch = () => {}; };
    check();
  };

  const reply = (origin: string, type: string, payload: Record<string, unknown>) => {
    window.parent.postMessage({ type, payload }, origin);
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !allowed.has(event.origin)) return;
    const message = embedHostMessage(event.data);
    if (!message) return;
    if (message.kind === "init") {
      if (embedded !== message.conversationId || hostOrigin !== event.origin) {
        stopWatch();
        startController?.abort();
        authenticated = false;
        generation++;
        credentialAttempt++;
      }
      embedded = message.conversationId;
      hostOrigin = event.origin;
      reply(event.origin, "nucleagent:ready", { conversationId: embedded, capabilities: { conversationRendered: true } });
      return;
    }
    if (message.conversationId !== embedded || event.origin !== hostOrigin) return;

    if (message.kind === "start") {
      if (!authenticated || started || !startConversation) return;
      started = true;
      startController = new AbortController();
      const signal = startController.signal;
      const currentGeneration = generation;
      const id = message.conversationId;
      const request = { input: message.input, ...(message.gen ? { gen: message.gen } : {}) };
      void (async () => {
        try {
          const createdConversationId = await startConversation(request, signal);
          if (disposed || currentGeneration !== generation) return;
          if (typeof createdConversationId !== "string" || !/^[1-9][0-9]*$/.test(createdConversationId)) throw new Error("START_FAILED");
          reply(event.origin, "nucleagent:conversation-created", { conversationId: id, createdConversationId });
        } catch {
          if (disposed || currentGeneration !== generation) return;
          reply(event.origin, "nucleagent:start-failed", { conversationId: id, code: "START_FAILED" });
        }
      })();
      return;
    }

    if (message.kind === "credential") {
      const id = message.conversationId;
      const attempt = ++credentialAttempt;
      authenticated = false;
      // ucToken 只作为参数穿过：不赋给任何变量，换票返回后本闭包不再持有引用。
      void exchange(message.ucToken).then((accessToken) => {
        if (disposed || attempt !== credentialAttempt) return;
        if (accessToken) {
          setAccessToken(accessToken);
          emitSessionChange(true);
        }
        reply(event.origin, "nucleagent:credential-ack", {
          conversationId: id,
          status: accessToken ? "ok" : "rejected",
        });
        authenticated = Boolean(accessToken);
        if (authenticated) watchRendered(event.origin, id);
      });
      return;
    }

    // 撤销必须两侧都做：只清前端的话 JWT 在有效期内仍然可用。
    const token = getAccessToken();
    stopWatch();
    authenticated = false;
    startController?.abort();
    generation++;
    credentialAttempt++;
    clearAccessToken();
    emitSessionChange(false);
    revokeServerSession(token);
  };

  window.addEventListener("message", onMessage);
  return () => {
    disposed = true;
    stopWatch();
    startController?.abort();
    window.removeEventListener("message", onMessage);
  };
}
