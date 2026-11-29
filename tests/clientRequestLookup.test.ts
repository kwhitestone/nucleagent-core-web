import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { registerPlatformRuntime } from "../src/contracts/platform-runtime.ts";
import { lookupClientRequest, sealClientRequest } from "../src/addons/conversation/api/clientRequest.ts";

test("lookup accepts only the authenticated endpoint envelope and never replays", async () => {
  const http = axios.create();
  let sessionVersion = 1;
  const dispose = registerPlatformRuntime({ http, getSessionVersion: () => sessionVersion } as any);
  let response: unknown = { code: 0, message: "ok", data: { clientRequestId: "request", status: "created", conversationId: 42 } };
  let status = 200;
  let fail = false;
  let changeSession = false;
  const calls: string[] = [];
  http.defaults.adapter = async (config) => {
    assert.equal(config.method, "get");
    calls.push(config.url!);
    if (changeSession) sessionVersion++;
    if (fail) throw new Error("timeout");
    return { config, data: response, headers: {}, status, statusText: "mock" };
  };
  assert.equal((await lookupClientRequest("conversation", "request")).conversationId, 42);
  assert.equal(calls[0], "/api/v1/addons/conversation/requests/conversation/request");
  response = { code: 0, data: { clientRequestId: "request", status: "pending", generationId: 9, generationIds: [9, 10] } };
  assert.equal((await lookupClientRequest("media", "request")).status, "pending");
  assert.equal(calls[1], "/api/v1/addons/conversation/requests/media/request");
  for (const state of ["failed", "not_found", "unknown"]) {
    response = { code: 0, data: { clientRequestId: "request", status: state } };
    assert.equal((await lookupClientRequest("media", "request")).status, state);
  }
  for (const invalid of [null, {}, { status: "not_found" }, { code: 0, data: { clientRequestId: "other", status: "not_found" } },
    { code: 0, data: { clientRequestId: "request", status: "created" } }]) {
    response = invalid;
    assert.equal((await lookupClientRequest("conversation", "request")).status, "unknown");
  }
  response = { code: 0, data: { clientRequestId: "request", status: "not_found" } };
  for (const code of [404, 500, 503]) {
    status = code;
    assert.equal((await lookupClientRequest("conversation", "request")).status, "unknown");
  }
  status = 200;
  fail = true;
  assert.equal((await lookupClientRequest("conversation", "request")).status, "unknown");
  fail = false;
  changeSession = true;
  await assert.rejects(lookupClientRequest("conversation", "request"), { name: "AbortError" });
  fail = true;
  await assert.rejects(lookupClientRequest("conversation", "request"), { name: "AbortError" });
  dispose();
});

test("seal posts kind only, surfaces absent + receipt, and reports a real state without sealing", async () => {
  const http = axios.create();
  registerPlatformRuntime({ http, getSessionVersion: () => 1 } as any);
  const calls: Array<[string, string, unknown]> = [];
  let response: unknown = { code: 0, data: { clientRequestId: "request", status: "absent", kind: "chat", receipt: "a.b.c" } };
  http.defaults.adapter = async (config) => {
    calls.push([config.method!, config.url!, JSON.parse(config.data)]);
    return { config, data: response, headers: {}, status: 200, statusText: "mock" };
  };
  assert.deepEqual(await sealClientRequest("request", "chat"), { status: "absent", kind: "chat", receipt: "a.b.c", clientRequestId: "request" });
  assert.deepEqual(calls, [["post", "/api/v1/addons/conversation/requests/request/seal", { kind: "chat" }]]);
  response = { code: 0, data: { clientRequestId: "request", status: "created", conversationId: 5, receipt: "x.y.z", kind: "chat" } };
  assert.equal((await sealClientRequest("request", "chat")).conversationId, 5);
  response = { code: 0, data: { clientRequestId: "request", status: "absent", receiptError: "receipt_identity_unavailable" } };
  const withheld = await sealClientRequest("request", "chat");
  assert.equal(withheld.receipt, undefined);
  assert.equal(withheld.receiptError, "receipt_identity_unavailable");
});
