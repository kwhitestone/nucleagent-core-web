<script setup lang="ts">
/**
 * MUYU-582 V7 `#/embed/composer`: host-driven (embedComposerProtocol). Only usable inside an iframe
 * whose parent origin is allow-listed; a successful commit navigates to `/c/:id`.
 */
import { allowedHostOrigins } from "@/composables/useEmbedHostHandshake";
import { EMBED_COMPOSER_RELEASED } from "@/composables/embedComposerProtocol";
import { configValue } from "@/runtimeConfig";

const available = EMBED_COMPOSER_RELEASED && window.parent !== window
  && allowedHostOrigins(configValue("VITE_EMBED_HOST_ORIGINS")).size > 0;
</script>

<template>
  <main class="embed-composer" data-testid="embed-composer">
    <p v-if="!available" role="status">编辑器不可用：请从已授权的宿主页面打开。</p>
    <p v-else role="status">正在连接宿主…</p>
  </main>
</template>
