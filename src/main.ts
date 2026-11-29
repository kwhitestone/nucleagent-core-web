import "@prism-fusion/editor-ui/style.css";
import {
  createPluginHost,
  type HeadlessPluginHost,
} from "@prism-fusion/plugin-runtime";
import { createPinia } from "pinia";
import { createApp, type App as VueApp } from "vue";

import administration from "./addons/administration";
import conversation from "./addons/conversation";
import modelCatalog from "./addons/model-catalog";
import platformApi from "./addons/platform-api";
import App from "./App.vue";
import { installEmbedHostHandshake } from "./composables/useEmbedHostHandshake";
import { installEmbedComposerProtocol } from "./composables/embedComposerProtocol";
import i18n from "./i18n";
import { configValue } from "./runtimeConfig";
import router, { coreRoutes } from "./router";
import "./styles/aurora.css";
import "./styles/global.css";

const MOUNT_ID = "core-app";

// 嵌入宿主在 iframe load 时就发 init，监听必须在模块求值阶段注册，
// 不能等异步的 mount()／addon install 完成，否则首次 init 会丢。
installEmbedHostHandshake(undefined, async (request, signal) => {
  await startup;
  const [{ startEmbedConversation }, { useConversationStore }, media] = await Promise.all([
    import("./composables/startEmbedConversation"),
    import("./addons/conversation/store/conversation"),
    import("./addons/conversation/api/media"),
  ]);
  return startEmbedConversation({
    create: (body) => useConversationStore().create(body),
    models: media.listMediaModels,
    generate: (body) => media.createGeneration(body as unknown as import("./addons/conversation/api/media").CreateGenerationBody),
    push: (to) => router.push(to),
  }, request, signal);
});

// MUYU-582 V7: `#/embed/composer` protocol; same early-registration reason as above.
installEmbedComposerProtocol(configValue("VITE_EMBED_HOST_ORIGINS"), {
  chatModels: async () => {
    await startup;
    const { listTypedModels } = await import("./contracts/model-catalog");
    return listTypedModels("chat", { includeUnavailable: false });
  },
  mediaModels: async (kind) => {
    await startup;
    return (await import("./addons/conversation/api/media")).listMediaModels(kind);
  },
  create: async (request) => {
    await startup;
    const { conversationBody, mediaBody } = await import("./composables/embedComposerProtocol");
    if (request.generation) {
      const [media, registry] = await Promise.all([import("./addons/conversation/api/media"), import("./addons/conversation/registry")]);
      const params = registry.requestParams(request.generation, registry.defaultParams(request.generation));
      return Number((await media.createGeneration(mediaBody(request, params))).conversationId);
    }
    const { useConversationStore } = await import("./addons/conversation/store/conversation");
    return (await useConversationStore().create(conversationBody(request))).id;
  },
  lookup: async (operation, clientRequestId) => {
    await startup;
    return (await import("./addons/conversation/api/clientRequest")).lookupClientRequest(operation, clientRequestId);
  },
  navigate: (conversationId) => void router.push(`/c/${conversationId}`),
  storage: sessionStorage,
});

let app: VueApp | null = null;
let host: HeadlessPluginHost | null = null;

async function mount(): Promise<void> {
  if (app) return;
  const nextApp = createApp(App);
  nextApp.use(createPinia());
  nextApp.use(i18n);

  const nextHost = createPluginHost({
    app: nextApp,
    router,
    coreRoutes,
    homePath: "/chat",
  });
  nextHost.register([platformApi, modelCatalog, administration, conversation]);
  await nextHost.install();
  nextApp.use(router);
  await router.isReady();
  nextApp.mount(`#${MOUNT_ID}`);
  app = nextApp;
  host = nextHost;

  if (!(globalThis as Record<string, unknown>).__MICRO_APP_ENVIRONMENT__) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    });
  }
}

async function unmount(): Promise<void> {
  await host?.uninstall();
  host = null;
  app?.unmount();
  app = null;
}

const w = globalThis as Record<string, unknown>;
if (w.__MICRO_APP_ENVIRONMENT__) {
  w.mount = mount;
  w.unmount = unmount;
}
export const startup = w.__MICRO_APP_ENVIRONMENT__ ? Promise.resolve() : mount();
