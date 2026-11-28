<script setup lang="ts">
/**
 * MUYU-365 thin host for the React chat island (plan §1.2 bridge 1–4). Auth, shell bridge,
 * router and sidebar store stay in Vue; React gets navigate/create/t as plain callbacks.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useConversationStore } from "@/addons/conversation/store/conversation";
import { readSettlement } from "@/addons/conversation/api/settlement";
import type { MountProps } from "@/chat-react/mount";
import type { ModelChoice } from "../api/types";

const props = defineProps<{ id?: string; initialModel?: ModelChoice }>();
const el = ref<HTMLElement | null>(null);
const router = useRouter();
const store = useConversationStore();
const { t, locale } = useI18n();
let island: { update(p: MountProps): void; unmount(): void } | undefined;
let disposed = false;

const chatProps = (): MountProps => ({
  conversationId: props.id,
  initialModel: props.initialModel,
  t: (key, named) => t(key, named ?? {}),
  locale: locale.value === "en" ? "en-US" : "zh-CN",
  navigate: (path) => void router.push(path),
  create: (payload) => store.create(payload),
  settlementReader: readSettlement,
  onFork: (conversation) => store.upsert(conversation),
});

onMounted(async () => {
  // Fetch this language's island strings alongside the island (no extra round trip; mount reuses the module).
  void (locale.value === "en" ? import("@/chat-react/islandStringsEn") : import("@/chat-react/islandStringsZh")).catch(() => {});
  const { mount } = await import("@/chat-react/mount");
  if (disposed || !el.value) return;
  island = mount(el.value, chatProps());
});
watch([() => props.id, locale], () => island?.update(chatProps()));
onBeforeUnmount(() => {
  disposed = true;
  island?.unmount();
});
</script>

<template>
  <div ref="el" class="view active view--scroll-hidden" data-chat-ui="react" />
</template>
