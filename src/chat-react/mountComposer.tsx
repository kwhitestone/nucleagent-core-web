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
      run: async (clientRequestId) => ({ conversationId: Number((await props.create({ ...payload, clientRequestId })).id) }),
    }).then((created) => ({ id: String(created.conversationId) }) as unknown as Conversation);
  };
  const createGeneration = (body: CreateGenerationBody): Promise<CreatedGeneration> => channel.submit({
    kind: body.kind, operation: "media", title: body.prompt, counts: { attachments: 0, skills: 0, tools: 0 },
    model: { providerId: body.providerId, model: body.model },
    run: async (clientRequestId) => {
      const created = await props.createGeneration({ ...body, clientRequestId });
      return { generationId: created.id, conversationId: created.conversationId };
    },
  }).then((created) => ({ id: created.generationId ?? 0, status: "queued", conversationId: created.conversationId }));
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

/** Layout to the host (DESIGN §4.3) and host viewport/focus into the composer (§4.3/§4.4). */
function useHostLayout(element: HTMLElement, channel: EmbedComposerChannel) {
  useEffect(() => {
    let last = "";
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // Popovers open upwards out of the island box, so scrollHeight misses them: measure their rects (V8).
        const open = [...element.querySelectorAll<HTMLElement>(".mc-menu:not([hidden]), .mc-tools-panel:not([hidden])")];
        const top = element.getBoundingClientRect().top + (parseFloat(element.style.paddingTop) || 0);
        element.style.paddingTop = `${Math.max(0, ...open.map((node) => top - node.getBoundingClientRect().top))}px`;
        const height = Math.min(900, Math.max(80, Math.ceil(element.getBoundingClientRect().height)));
        if (open.length && height <= window.innerHeight) element.scrollIntoView({ block: "nearest" });
        const next = `${height}`;
        if (next !== last) { last = next; channel.post("layout", { mode: "inline", height }); }
      });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    const mutation = new MutationObserver(measure);
    mutation.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "open"] });
    element.addEventListener("animationend", measure); // the pop-in animation scales the menu while it runs
    // 575 V10: a press on the host page only blurs this window; treat it as an outside press (closes open menus).
    const blur = () => document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    window.addEventListener("blur", blur);
    const off = channel.onHost((kind, payload) => {
      if (kind === "focus") element.querySelector<HTMLTextAreaElement>(".mc-input")?.focus();
      else { element.style.setProperty("--embed-menu-max", `${payload.maxMenuHeight}px`); measure(); } // the open menu resizes to the hint
    });
    measure();
    return () => { cancelAnimationFrame(frame); resize.disconnect(); mutation.disconnect(); element.removeEventListener("animationend", measure); window.removeEventListener("blur", blur); off(); };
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
