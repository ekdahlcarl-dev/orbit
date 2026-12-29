import assert from "node:assert/strict";
import test from "node:test";
import { authorizeCloudWorker, runCloudBatch } from "./cloud-worker";
import { isAllowedIdentity } from "./auth/oauth";

const secret = "a".repeat(43);
const env = { ORBIT_CLOUD_MODE: "true", ORBIT_CLOUD_WORKER_ENABLED: "true", ORBIT_CLOUD_WORKER_SECRET: secret };
test("cloud worker is opt-in and rejects missing, weak or incorrect credentials", () => {
  assert.equal(authorizeCloudWorker("Bearer " + secret, {}), 503);
  assert.equal(authorizeCloudWorker("Bearer " + secret, { ...env, ORBIT_CLOUD_WORKER_ENABLED: "false" }), 503);
  assert.equal(authorizeCloudWorker("Bearer short", { ...env, ORBIT_CLOUD_WORKER_SECRET: "short" }), 503);
  assert.equal(authorizeCloudWorker(null, env), 401);
  assert.equal(authorizeCloudWorker("Bearer " + "b".repeat(43), env), 401);
  assert.equal(authorizeCloudWorker("Bearer " + secret, env), 200);
});
test("cloud mode admits only the configured immutable identity; local behavior unchanged", () => {
  const user = { id: 42, login: "owner" };
  assert.equal(isAllowedIdentity(user, {}), true);
  assert.equal(isAllowedIdentity(user, { ORBIT_CLOUD_MODE: "true" }), false);
  assert.equal(isAllowedIdentity(user, { ORBIT_CLOUD_MODE: "true", ORBIT_CLOUD_OWNER_ID: "42" }), true);
  assert.equal(isAllowedIdentity({ ...user, id: 43 }, { ORBIT_CLOUD_MODE: "true", ORBIT_CLOUD_OWNER_ID: "42" }), false);
  assert.equal(isAllowedIdentity(user, { ORBIT_CLOUD_MODE: "true", ORBIT_CLOUD_OWNER_ID: "4.2e1" }), false);
});
test("cloud batch stops when queue is idle or another tick is busy", async () => {
  let calls = 0;
  const result = await runCloudBatch(async () => ++calls === 1 ? "processed" : "idle");
  assert.equal(calls, 2);
  assert.equal(result.attempted, 1);
  assert.equal(result.outcome, "idle");
  assert.equal((await runCloudBatch(async () => "busy")).attempted, 0);
});
test("cloud batch limits attempts and stops starting iterations after time budget", async () => {
  let clock = 0;
  const result = await runCloudBatch(async () => { clock += 100; return "processed"; }, () => clock, 8, 200);
  assert.equal(result.attempted, 2);
  assert.equal((await runCloudBatch(async () => "processed", () => 0, 3)).attempted, 3);
});
