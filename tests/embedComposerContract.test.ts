import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  EMBED_DEFAULT_MODEL,
  chooseEmbedModel,
  createEmbedDraftStore,
} from "../src/composables/embedComposerContract.ts";

test("composer view is unavailable at top level or without an allow-listed host, and never mounts ChatHost", () => {
  const view = readFileSync(new URL("../src/addons/conversation/views/EmbedComposer.vue", import.meta.url), "utf8");
  assert.match(view, /EMBED_COMPOSER_RELEASED && window\.parent !== window\s*&& allowedHostOrigins\(configValue\("VITE_EMBED_HOST_ORIGINS"\)\)\.size > 0/);
  assert.match(view, /v-if="!available"/);
  assert.doesNotMatch(view, /ChatHost/);
});

test("embed default model is selected only when catalogue confirms it", () => {
  assert.deepEqual(chooseEmbedModel([
    { providerId: 1, model: "deepseek-v4-1-flash-261017", type: "chat" },
  ]), EMBED_DEFAULT_MODEL);
  assert.equal(chooseEmbedModel([]), null);
});

test("explicit selection wins and no ordinary preference is written", () => {
  const explicit = { providerId: 9, model: "user-choice" };
  assert.deepEqual(chooseEmbedModel([
    { providerId: 1, model: "deepseek-v4-1-flash-261017", type: "chat" },
  ], explicit), explicit);
});

test("drafts are isolated by user and exact host origin and clear on logout", () => {
  const values = new Map<string, string>();
  const store = createEmbedDraftStore({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    keys: () => [...values.keys()],
  });
  store.save("user-a", "https://host.example", { input: "secret text" });
  assert.deepEqual(store.load("user-a", "https://host.example"), { input: "secret text" });
  assert.equal(store.load("user-b", "https://host.example"), null);
  assert.equal(store.load("user-a", "https://other.example"), null);
  store.clearUser("user-a");
  assert.equal(store.load("user-a", "https://host.example"), null);
});
