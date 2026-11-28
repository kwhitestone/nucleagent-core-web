<script setup lang="ts">
import { onMounted, ref } from "vue";
import { listTypedModels } from "@/contracts/model-catalog";
import type { ModelChoice } from "../api/types";
import ChatHost from "./ChatHost.vue";
import { chooseEmbedModel } from "@/composables/embedComposerContract";

const model = ref<ModelChoice | null>(null);
const failure = ref(false);
const loading = ref(true);
const releaseVerified = false;

onMounted(async () => {
  if (!releaseVerified) return;
  try {
    const catalogue = await listTypedModels("chat", { includeUnavailable: false });
    model.value = chooseEmbedModel(catalogue ?? []);
    failure.value = !model.value;
  } catch {
    failure.value = true;
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <main class="embed-composer" data-testid="embed-composer">
    <p v-if="!releaseVerified" role="status">编辑器暂未开放。</p>
    <p v-else-if="loading" role="status">正在加载编辑器…</p>
    <section v-else-if="failure" role="alert">
      <p>编辑器暂时不可用。</p>
      <button type="button" @click="$router.push('/chat')">使用经典快速模式</button>
    </section>
    <ChatHost v-else :initial-model="model ?? undefined" />
  </main>
</template>
