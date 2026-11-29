<script setup lang="ts">
/**
 * MUYU-582 V7 `#/embed/composer`: the native Nuc Composer inside an allow-listed host iframe (DESIGN §3).
 * Mounted only after credential-ack; sends go through the host (intent → commit) via embedComposerProtocol.
 */
import { onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { allowedHostOrigins } from "@/composables/useEmbedHostHandshake";
import { EMBED_COMPOSER_RELEASED, embedComposerChannel } from "@/composables/embedComposerProtocol";
import { SESSION_CHANGE_EVENT } from "@/contracts/platform-runtime";
import { configValue } from "@/runtimeConfig";
import { useConversationStore } from "@/addons/conversation/store/conversation";
import { createGeneration } from "@/addons/conversation/api/media";
import { readSettlement } from "@/addons/conversation/api/settlement";
import type { ComposerMountProps } from "@/chat-react/mountComposer";

const available = EMBED_COMPOSER_RELEASED && window.parent !== window
  && allowedHostOrigins(configValue("VITE_EMBED_HOST_ORIGINS")).size > 0;
const channel = available ? embedComposerChannel() : null;
const authenticated = ref(!!channel?.state.authenticated);
const el = ref<HTMLElement | null>(null);
const store = useConversationStore();
const { t, locale } = useI18n();
let island: { update(p: ComposerMountProps): void; unmount(): void } | undefined;
let disposed = false;
let user: string | null = null;

const props = (): ComposerMountProps => ({
  channel: channel!,
  t: (key, named) => t(key, named ?? {}),
  locale: locale.value === "en" ? "en-US" : "zh-CN",
  create: (payload) => store.create(payload),
  createGeneration,
  settlementReader: readSettlement,
});

const offChannel = channel?.subscribe(() => { authenticated.value = channel.state.authenticated; user = channel.state.userId ?? user; });
// Logout / account switch: drop the previous user's drafts and the mounted composer.
const onSession = async (event: Event) => {
  if ((event as CustomEvent<{ authenticated?: boolean }>).detail?.authenticated !== false || !user) return;
  (await import("@/chat-react/mountComposer")).clearEmbedDrafts(user);
  user = null;
};
window.addEventListener(SESSION_CHANGE_EVENT, onSession);

watch([authenticated, el], async ([ok, element]) => {
  if (!ok) { island?.unmount(); island = undefined; return; }
  if (!element || island) return;
  const { mountComposer } = await import("@/chat-react/mountComposer");
  if (disposed || island || !authenticated.value || !el.value) return;
  island = mountComposer(el.value, props());
}, { immediate: true });
watch(locale, () => island?.update(props()));
onBeforeUnmount(() => {
  disposed = true;
  offChannel?.();
  window.removeEventListener(SESSION_CHANGE_EVENT, onSession);
  island?.unmount();
});
</script>

<template>
  <main class="embed-composer" data-testid="embed-composer" data-embed="composer">
    <p v-if="!available" role="status">编辑器不可用：请从已授权的宿主页面打开。</p>
    <p v-else-if="!authenticated" role="status" aria-live="polite">正在连接宿主…</p>
    <div v-show="available && authenticated" ref="el" class="embed-composer-island" data-chat-ui="react" />
  </main>
</template>

<style scoped>
/* V8: fill the iframe and sit on its bottom edge, so upward menus open into the space the host grows above it. */
.embed-composer { height: 100%; display: flex; flex-direction: column; justify-content: flex-end; background: transparent; color-scheme: light; }
</style>
<style>
/* The area above the composer is see-through over the host page (only on this route). */
html:has([data-embed="composer"]), body:has([data-embed="composer"]) { background: transparent; }
</style>
