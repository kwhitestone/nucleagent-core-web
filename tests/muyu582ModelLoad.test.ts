import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createServer, type ViteDevServer } from "vite";
import { initializeRuntimeFixture } from "./fixtures/runtimeConfig.ts";

// MUYU-582 V12: under a weak link (400 ms, 50 kB/s) the catalog bodies (provider list 1.25 MB) outlive the shared 15 s
// axios timeout. Catalog GETs get their own 45 s, and the site compresses JSON/JS/CSS (SSE excluded).
let vite: ViteDevServer;
let catalog: typeof import("../src/addons/model-catalog/api/catalog.ts").modelCatalog;
let dispose: () => void;
const seen: Array<{ url: string; timeout?: number }> = [];
before(async () => {
  vite = await createServer({ appType: "custom", optimizeDeps: { noDiscovery: true, entries: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  await initializeRuntimeFixture(vite);
  const { registerPlatformRuntime } = await vite.ssrLoadModule("/src/contracts/platform-runtime.ts");
  dispose = registerPlatformRuntime({ getAccessToken: () => "fixture", getSessionVersion: () => 1, http: {
    get: async (url: string, config?: { timeout?: number }) => { seen.push({ url, timeout: config?.timeout }); return { data: { data: [], typesAvailable: true } }; },
  } });
  ({ modelCatalog: catalog } = await vite.ssrLoadModule("/src/addons/model-catalog/api/catalog.ts") as typeof import("../src/addons/model-catalog/api/catalog.ts"));
});
after(async () => { dispose?.(); await vite?.close(); });

test("V12 catalog GETs carry their own 45 s timeout (the shared 15 s default stays for everything else)", async () => {
  seen.length = 0;
  await catalog.listProviders();
  await catalog.listTypedModels("chat", { includeUnavailable: true });
  assert.deepEqual(seen.map((entry) => entry.timeout), [45000, 45000]);
  assert.match(readFileSync("src/addons/platform-api/api/http.ts", "utf8"), /timeout: 15000/, "global default unchanged");
  assert.match(readFileSync("src/chat-react/modelSelection.ts", "utf8"), /provider\/models", \{ timeout: 45000,/, "capability read too");
});

test("V12 nginx compresses JSON/JS/CSS behind the ingress, never the SSE stream", () => {
  const nginx = readFileSync("nginx.conf.template", "utf8");
  assert.match(nginx, /^\s*gzip on;$/m);
  assert.match(nginx, /^\s*gzip_proxied any;$/m);
  const types = nginx.match(/^\s*gzip_types ([^;]+);$/m)?.[1].split(/\s+/) ?? [];
  for (const type of ["application/json", "application/javascript", "text/css"]) assert.ok(types.includes(type), type);
  assert.ok(!types.includes("text/event-stream"));
});
