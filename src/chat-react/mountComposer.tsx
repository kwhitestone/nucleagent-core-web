import { useEffect, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useAui, useAuiState } from "@assistant-ui/react";
import { Composer, useChatComposer, type ChatProps } from "./ChatApp";
import { WorkflowForm } from "./WorkflowForm";
import { loadIslandStrings, type MountProps } from "./mount";
import { ThreadPrimitive } from "./auiPrimitives";
import { preloadChatStrategy } from "./chatStrategy";
import type { IslandStrings } from "./islandStringsZh";
import type { Conversation, CreateConversationRequest } from "@/addons/conversation/api/types";
import type { CreateGenerationBody, CreatedGeneration } from "@/addons/conversation/api/media";
import { PREFILL_MAX, type EmbedComposerChannel, type Kind } from "@/composables/embedComposerProtocol";
import { EMBED_DEFAULT_MODEL, createEmbedDraftStore } from "@/composables/embedComposerContract";
import { placePopover, type Grow } from "./embedPlacement";

/**
 * MUYU-582 V7 `/embed/composer`: only the native new-chat Composer (DESIGN §3), same hook as ChatApp.
 * Create goes through the host: intent → (host engine task) → commit → native create with clientRequestId.
 */
export interface ComposerMountProps extends Omit<MountProps, "conversationId" | "initialModel" | "composerOnly" | "navigate"> {
  channel: EmbedComposerChannel;
  createGeneration(body: CreateGenerationBody): Promise<CreatedGeneration>;
}

const drafts = createEmbedDraftStore(Object.assign(Object.create(null), {
  getItem: (key: string) => localStorage.getItem(key), setItem: (key: string, value: string) => localStorage.setItem(key, value),
  removeItem: (key: string) => localStorage.removeItem(key), keys: () => Object.keys(localStorage),
}));

// UNKNOWN is never handed back to the editable box (the channel keeps it locked until resolve); only definite failures are.
const unknown = (error: Error): never => { if (error?.name === "EmbedUnknownError") return new Promise<never>(() => {}) as never; throw error; };

// One host intent per send: a 409 keeps its status (the channel seals it) but loses the reason code, so the shared
// composer's re-read-and-resend never fires inside one intent.
export const once = (error: { status?: number }): never => { throw error?.status === 409 ? Object.assign(Object.create(error), { body: undefined, problem: undefined }) : error; };

const counts = (payload: Partial<CreateConversationRequest>) => ({
  attachments: payload.attachments?.length ?? 0, skills: payload.skillIds?.length ?? 0, tools: payload.toolIds?.length ?? 0,
});

function EmbedComposer(props: ChatProps & { channel: EmbedComposerChannel; createGeneration: ComposerMountProps["createGeneration"] }) {
  const { channel } = props;
  const state = useSyncExternalStore(channel.subscribe, () => `${channel.state.authenticated}:${channel.state.awaiting}`);
  const awaiting = state.endsWith("true");
  // Host commit gates every create: the native bodies are unchanged, plus clientRequestId (DESIGN §5.2).
  const create = (payload: CreateConversationRequest): Promise<Conversation> => {
    const kind: Kind = payload.toolInvocation?.generation?.kind ?? "chat";
    return channel.submit({
      kind, operation: "conversation", title: payload.input, counts: counts(payload),
      model: { providerId: Number(payload.providerId ?? 0), model: payload.model ?? "" },
      run: async (clientRequestId) => ({ conversationId: Number((await props.create({ ...payload, clientRequestId }).catch(once)).id) }),
    }).then((created) => ({ id: String(created.conversationId) }) as unknown as Conversation, unknown);
  };
  const createGeneration = (body: CreateGenerationBody): Promise<CreatedGeneration> => channel.submit({
    kind: body.kind, operation: "media", title: body.prompt, counts: { attachments: 0, skills: 0, tools: 0 },
    model: { providerId: body.providerId, model: body.model },
    run: async (clientRequestId) => {
      const created = await props.createGeneration({ ...body, clientRequestId });
      return { generationId: created.id, conversationId: created.conversationId };
    },
  }).then((created) => ({ id: created.generationId ?? 0, status: "queued", conversationId: created.conversationId }), unknown);
  const chat = useChatComposer({ ...props, create, createGeneration, initialModel: EMBED_DEFAULT_MODEL, composerOnly: true, navigate: () => {} });
  const { t, settings, preference, grants, inFlight, start, profilePanel, runtime } = chat;
  // V12: no status while the catalog is unread or failed (a failed read is not a missing default).
  const modelStatus = settings.busy || settings.catalog !== "ready" ? null : !settings.model ? "default_unavailable"
    : settings.model.providerId === EMBED_DEFAULT_MODEL.providerId && settings.model.model === EMBED_DEFAULT_MODEL.model ? "applied" : "user_selected";
  useEffect(() => {
    if (modelStatus) channel.post("model", { status: modelStatus, ...(settings.model ? { model: { providerId: Number(settings.model.providerId), model: settings.model.model } } : {}) });
  }, [modelStatus, settings.model?.providerId, settings.model?.model]);
  // Locked while a request is unconfirmed; no default model = send off until the user picks one (never substituted).
  const locked = { ...settings, busy: settings.busy || awaiting };
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.ViewportProvider>
      <DraftKeeper channel={channel} />
      <Composer t={t} settings={locked} grants={grants} inFlight={inFlight} autoFocus={false}
        preferenceReady={preference.ready && (!!settings.media || !!settings.model)}
        workflow={<WorkflowForm t={t} disabled={locked.busy || !settings.allowed || (!settings.media && !preference.ready)} submit={async (toolInvocation, name) => {
          await start({ input: `${t("chatReact.workflowRun")}: ${name}`, toolIds: [toolInvocation.toolId], toolInvocation });
        }} />}
        profile={profilePanel} controls={<>{modelStatus === "default_unavailable" && <p role="status" data-testid="mc-embed-model-unavailable">{t("chatReact.defaultModelUnresolved")}</p>}{preference.error && <p role="alert">{t("chatReact.preferenceError")}</p>}</>}
        placeholder={t("chatReact.embedPlaceholder")} top={<ContextChips channel={channel} />} />
      </ThreadPrimitive.ViewportProvider>
    </AssistantRuntimeProvider>
  );
}

/** Draft text per (Nuc user, host origin, slot); restored once, cleared after a confirmed send (the composer empties). */
function DraftKeeper({ channel }: { channel: EmbedComposerChannel }) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const { userId, hostOrigin, slot } = channel.state;
  const scope = userId && hostOrigin && slot ? { user: userId, origin: `${hostOrigin}#${slot}` } : null;
  const restored = useRef(false);
  useEffect(() => {
    if (!scope) return;
    if (!restored.current) {
      restored.current = true;
      const draft = drafts.load(scope.user, scope.origin);
      if (draft?.input) aui.composer().setText(draft.input);
    }
    // v3 prefill: registered after the restore, so whichever arrives later wins. Text only: no focus, no send.
    return channel.onPrefill((value, mode) => {
      const current = aui.composer().getState().text;
      const next = mode === "append" && current ? `${current}\n${value}` : value;
      if ([...next].length > PREFILL_MAX) return "TEXT_TOO_LONG";
      aui.composer().setText(next);
      return null;
    });
  }, [scope?.user, scope?.origin]);
  useEffect(() => {
    if (!scope || !restored.current) return;
    if (text) drafts.save(scope.user, scope.origin, { input: text });
    else drafts.clear(scope.user, scope.origin);
  }, [text, scope?.user, scope?.origin]);
  return null;
}

/** v3 host context chips: display only (no button, no focus stop), never part of any create body. */
function ContextChips({ channel }: { channel: EmbedComposerChannel }) {
  const chips = useSyncExternalStore(channel.subscribe, () => channel.state.chips);
  if (!chips.length) return null;
  return <div className="mc-chips mc-context-chips" data-testid="mc-context-chips">
    {chips.map((chip) => <span key={`${chip.kind}:${chip.id}`} className="mc-chip" data-kind={chip.kind} title={chip.label}>{chip.label}</span>)}
  </div>;
}

/** Clears a signed-out user's drafts (logout / account switch). */
export const clearEmbedDrafts = (userId: string) => drafts.clearUser(userId);

type Safe = { top: number; bottom: number; left: number; right: number; seq: number };
const POPOVERS = ".mc-menu:not([hidden]), .mc-tools-panel:not([hidden])";
const outsidePress = () => document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));

/**
 * Layout to the host (DESIGN §4.3) and host viewport/focus into the composer (§4.3/§4.4).
 * layoutV4 (BOUNDARY-FROZEN.md, 575 HOST-CONTRACT §2–§3, HOST-ACK.md): once the host sent a safe area, a menu is placed
 * by placePopover in inline-box coordinates, hidden until the host acks with an `expanded` viewport, and the island is
 * pinned at (-U.x,-U.y) so it does not move. No paddingTop, no scrollIntoView, no timed force-show; a host-initiated
 * inline closes the menu without moving focus (R1).
 */
function useHostLayout(element: HTMLElement, channel: EmbedComposerChannel) {
  useEffect(() => {
    let last = "";
    let frame = 0;
    let safe: Safe | null = null;
    const focus = window.HTMLElement.prototype.focus; // shortcut: document-wide while v4 is on; this iframe document is the composer only
    let inline = { w: 0, h: 0 };
    let base = { x: 0, y: 0, w: 0, h: 0 }; // the island's own rect inside the inline box (bottom-anchored, so y may be > 0)
    let open: { node: HTMLElement; lock: Grow; basis: number; shown: boolean; u: { x: number; y: number } } | null = null;
    const send = (payload: Record<string, unknown>) => {
      const key = JSON.stringify(payload);
      if (key !== last) { last = key; channel.post("layout", payload); return true; }
      return false;
    };
    const unpin = () => { Object.assign(element.style, { position: "", left: "", top: "", width: "", height: "" }); };
    const release = (node: HTMLElement) => {
      node.removeAttribute("data-embed-pending");
      Object.assign(node.style, { position: "", left: "", top: "", right: "", bottom: "", margin: "", width: "", maxHeight: "" });
    };
    const show = () => {
      if (!open) return;
      open.shown = true;
      open.node.removeAttribute("data-embed-pending");
      Object.assign(element.style, { position: "fixed", left: `${base.x - open.u.x}px`, top: `${base.y - open.u.y}px`, width: `${base.w}px`, height: `${base.h}px` });
    };
    const placeV4 = (area: Safe) => {
      const node = element.querySelector<HTMLElement>(POPOVERS);
      if (!node) {
        if (open) { release(open.node); unpin(); open = null; }
        // Measured only while the frame is inline: an expanded frame would put the bottom-anchored island elsewhere.
        if (!last.includes('"expanded"')) {
          const r = element.getBoundingClientRect();
          base = { x: r.left, y: r.top, w: r.width, h: r.height };
          inline = { w: window.innerWidth, h: Math.min(900, Math.max(80, Math.ceil(r.height))) };
        }
        send({ mode: "inline", height: inline.h });
        return;
      }
      // Another menu or a sub-page replaced the open one: the island stays pinned until the host acks the new rect.
      if (open && open.node !== node) { release(open.node); open = { node, lock: {}, basis: 0, shown: false, u: open.u }; last = ""; }
      // Inline-box coordinates: offsets from the island plus where the island sits in the inline box.
      const now = element.getBoundingClientRect();
      const origin = { top: now.top - base.y, left: now.left - base.x };
      const trigger = node.parentElement!.querySelector<HTMLElement>("[aria-haspopup]")!;
      const t = trigger.getBoundingClientRect();
      Object.assign(node.style, { maxHeight: "", width: "" });
      const r = node.getBoundingClientRect(); // offset sizes ignore the pop-in scale
      const p = placePopover({ top: t.top - origin.top, bottom: t.bottom - origin.top, left: t.left - origin.left, right: t.right - origin.left }, area,
        { w: Math.max(node.offsetWidth, r.width), h: Math.max(node.offsetHeight, r.height) }, !node.closest(".mc-add"), inline, open?.lock);
      if (!p) { outsidePress(); trigger.focus(); return; } // its side has no row left: close, focus back to the trigger
      Object.assign(node.style, { position: "fixed", left: `${p.x - base.x}px`, top: `${p.y - base.y}px`, right: "auto", bottom: "auto", margin: "0", width: `${p.w}px`, maxHeight: `${p.h}px` });
      open ??= { node, lock: {}, basis: 0, shown: false, u: { x: 0, y: 0 } };
      open.lock = { ...p.grow, ...open.lock };
      if (send({ mode: "expanded", height: inline.h, popoverRect: { x: p.x, y: p.y, w: p.w, h: p.h, basis: area.seq } })) {
        // F1: a shown menu stays shown while the host follows (same side); its pin moves on the next expanded ack.
        Object.assign(open, { basis: area.seq, u: { x: Math.min(0, p.x), y: Math.min(0, p.y) } });
      }
      if (!open.shown) node.setAttribute("data-embed-pending", "true");
    };
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (safe) return placeV4(safe);
        // v3 host: popovers open upwards out of the island box, so scrollHeight misses them: measure their rects (V8).
        const open = [...element.querySelectorAll<HTMLElement>(POPOVERS)];
        const top = element.getBoundingClientRect().top + (parseFloat(element.style.paddingTop) || 0);
        element.style.paddingTop = `${Math.max(0, ...open.map((node) => top - node.getBoundingClientRect().top))}px`;
        const height = Math.min(900, Math.max(80, Math.ceil(element.getBoundingClientRect().height)));
        if (open.length && height <= window.innerHeight) element.scrollIntoView({ block: "nearest" });
        send({ mode: "inline", height });
      });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    const mutation = new MutationObserver(measure);
    mutation.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "open"] });
    element.addEventListener("animationend", measure); // the pop-in animation scales the menu while it runs
    // 575 V10: a press on the host page only blurs this window; treat it as an outside press (closes open menus).
    window.addEventListener("blur", outsidePress);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.target !== document.body || document.activeElement !== document.body) return;
      const menus = document.querySelectorAll(POPOVERS);
      const menu = menus[0];
      if (menus.length === 1 && element.contains(menu) && !menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))) event.preventDefault();
    };
    document.addEventListener("keydown", escape);
    const off = channel.onHost((kind, payload) => {
      if (kind === "focus") return void element.querySelector<HTMLTextAreaElement>(".mc-input")?.focus();
      element.style.setProperty("--embed-menu-max", `${payload.maxMenuHeight}px`); // the open menu resizes to the hint
      const area = payload.safeArea as Safe | undefined;
      if (area && !safe) {
        Object.assign(element.style, { paddingTop: "", transform: "translate(0)" }); // fixed popovers: inline-box coordinates
        // Menus focus their first item while the frame is still inline-sized; that must never scroll the host (§4.1).
        window.HTMLElement.prototype.focus = function (options?: FocusOptions) { focus.call(this, { ...options, preventScroll: true }); };
      }
      if (area && area.seq >= (safe?.seq ?? 0)) safe = area; // an older seq only acks
      if (safe && open) {
        const seq = area?.seq ?? open.basis;
        if (payload.layout === "expanded" && seq === open.basis) return show();
        if (payload.layout !== "expanded" && open.shown) return outsidePress(); // R1: the host collapsed on its own
        if (seq <= open.basis) return; // inline for the same seq while waiting is not an ack
      }
      measure();
    });
    measure();
    return () => { window.HTMLElement.prototype.focus = focus; cancelAnimationFrame(frame); resize.disconnect(); mutation.disconnect(); element.removeEventListener("animationend", measure); window.removeEventListener("blur", outsidePress); document.removeEventListener("keydown", escape); off(); };
  }, [element, channel]);
}

function Island(props: ChatProps & { channel: EmbedComposerChannel; createGeneration: ComposerMountProps["createGeneration"]; element: HTMLElement }) {
  useHostLayout(props.element, props.channel);
  return <EmbedComposer {...props} />;
}

/** Entry of the lazily loaded composer chunk; EmbedComposer.vue mounts it only after credential-ack. */
export function mountComposer(element: HTMLElement, props: ComposerMountProps) {
  void preloadChatStrategy(window.location.origin);
  const root = createRoot(element);
  let latest = 0;
  let dead = false;
  const render = (next: ComposerMountProps) => {
    const n = ++latest;
    void loadIslandStrings(next.locale).catch(() => ({}) as IslandStrings).then((strings) => {
      if (!dead && n === latest) root.render(<Island {...next} strings={strings} element={element} navigate={() => {}} />);
    });
  };
  render(props);
  return { update: render, unmount: () => { dead = true; root.unmount(); } };
}
