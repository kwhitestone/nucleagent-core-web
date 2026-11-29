import type { PluginModule } from "@prism-fusion/plugin-runtime";
import type { Component } from "vue";

import router from "@/router";
import { authenticatedRoute } from "@/contracts/platform-runtime";
import { installShellBridge } from "./composables/useShellBridge";
import { bindDeleteRouter } from "./composables/useConversationDelete";
import { followChatUiQuery, loadedChatUi } from "@/chat-react/chatUi";

// MUYU-365: the React island only loads when the switch says so; default stays the Vue view.
const chatView = (vue: () => Promise<{ default: Component }>) => () =>
  loadedChatUi() === "react" ? import("./views/ChatHost.vue") : vue();

let removeShellBridge: (() => void) | undefined;
let removeChatUiGuard: (() => void) | undefined;

const conversation: PluginModule = {
  name: "conversation",
  description: "Conversation creation, execution and streamed task experience",
  manifest: {
    apiVersion: "prism-fusion/v2",
    kind: "frontend-addon",
    id: "conversation",
    version: "0.1.0",
    requires: [{ id: "platform-api" }, { id: "model-catalog" }],
    routeScopes: ["/chat", "/creation", "/tasks", "/c", "/b", "/agents", "/generate", "/deleted", "/embed"],
  },
  routes: [
    {
      path: "/chat",
      name: "chat",
      component: authenticatedRoute(chatView(() => import("./views/Home.vue"))),
      meta: { requiresAuth: true },
    },
    {
      path: "/embed/composer",
      name: "embed-composer",
      // No requiresAuth: the host delivers the credential over the protocol; top-level opens only show "unavailable".
      component: () => import("./views/EmbedComposer.vue"),
      meta: { embedOnly: true },
    },
    // 创作 merged into 任务: old links and bookmarks land on the task form.
    { path: "/creation", redirect: "/tasks" },
    {
      path: "/tasks",
      name: "tasks",
      component: authenticatedRoute(() => import("./views/TaskSetup.vue")),
      meta: { requiresAuth: true },
    },
    {
      path: "/b/:groupId",
      name: "broadcast-conversation",
      component: authenticatedRoute(() => import("./views/BroadcastConversation.vue")),
      meta: { requiresAuth: true },
      props: (route) => ({ groupId: route.params.groupId as string }),
    },
    {
      path: "/agents",
      name: "agent-list",
      component: authenticatedRoute(() => import("./views/AgentList.vue"), ["/agents"]),
      meta: { requiresAuth: true },
    },
    {
      path: "/agents/:templateId",
      name: "agent-instance",
      component: authenticatedRoute(() => import("./views/AgentInstance.vue")),
      meta: { requiresAuth: true },
      props: (route) => ({ templateId: route.params.templateId as string }),
    },
    {
      path: "/generate/:kind(image|video)",
      name: "generate",
      component: authenticatedRoute(() => import("./views/Generate.vue")),
      meta: { requiresAuth: true },
      props: (route) => ({ kind: route.params.kind as string }),
    },
    {
      path: "/deleted",
      name: "recently-deleted",
      component: authenticatedRoute(() => import("./views/RecentlyDeleted.vue")),
      meta: { requiresAuth: true },
    },
    {
      path: "/c/:id",
      name: "conversation",
      component: authenticatedRoute(chatView(() => import("./views/Conversation.vue"))),
      meta: { requiresAuth: true },
      props: (route) => ({ id: route.params.id as string }),
    },
  ],
  setup() {
    bindDeleteRouter(router);
    removeShellBridge = installShellBridge(router);
    // Reload into the URL that carries ?chatUi=, so chatUi() reads (and persists) it at boot.
    removeChatUiGuard = router.beforeEach((to) => followChatUiQuery(to.query.chatUi, () => {
      history.replaceState(history.state, "", router.resolve(to).href);
      location.reload();
    }));
  },
  destroy() {
    removeShellBridge?.();
    removeShellBridge = undefined;
    removeChatUiGuard?.();
    removeChatUiGuard = undefined;
  },
};

export default conversation;
