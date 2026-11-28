import type { ModelChoice } from "../addons/conversation/api/types.ts";
import type { TypedModel } from "../contracts/model-catalog.ts";

export const EMBED_DEFAULT_MODEL: ModelChoice = {
  providerId: 1,
  model: "deepseek-v4-1-flash-261017",
};

type Draft = { input: string };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem"> & {
  keys?: () => string[];
  length?: number;
  key?: (index: number) => string | null;
};

const draftKey = (userId: string, hostOrigin: string) =>
  `nucleagent:embed-draft:v7:${encodeURIComponent(userId)}:${encodeURIComponent(hostOrigin)}`;

export function chooseEmbedModel(
  catalogue: Pick<TypedModel, "providerId" | "model" | "type">[],
  explicit?: ModelChoice,
): ModelChoice | null {
  if (explicit) return explicit;
  return catalogue.some((entry) => entry.type === "chat" && entry.providerId === EMBED_DEFAULT_MODEL.providerId && entry.model === EMBED_DEFAULT_MODEL.model)
    ? EMBED_DEFAULT_MODEL
    : null;
}

export function createEmbedDraftStore(storage: Storage) {
  const load = (userId: string, hostOrigin: string): Draft | null => {
    try {
      const value = JSON.parse(storage.getItem(draftKey(userId, hostOrigin)) ?? "null") as unknown;
      return value && typeof value === "object" && typeof (value as Draft).input === "string"
        ? { input: (value as Draft).input }
        : null;
    } catch {
      return null;
    }
  };
  return {
    load,
    save(userId: string, hostOrigin: string, draft: Draft) {
      storage.setItem(draftKey(userId, hostOrigin), JSON.stringify({ input: draft.input }));
    },
    clearUser(userId: string) {
      const prefix = `nucleagent:embed-draft:v7:${encodeURIComponent(userId)}:`;
      const keys = storage.keys?.() ?? (storage.key && typeof storage.length === "number"
        ? Array.from({ length: storage.length }, (_, index) => storage.key?.(index)).filter((key): key is string => !!key)
        : []);
      for (const key of keys) if (key.startsWith(prefix)) storage.removeItem(key);
    },
    clear(userId: string, hostOrigin: string) {
      storage.removeItem(draftKey(userId, hostOrigin));
    },
  };
}
