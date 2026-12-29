import { timingSafeEqual } from "node:crypto";
import type { WorkerIterationResult } from "../worker/iteration";

export function authorizeCloudWorker(header: string | null, env: Record<string, string | undefined> = process.env): 200 | 401 | 503 {
  const secret = env.ORBIT_CLOUD_WORKER_SECRET;
  if (env.ORBIT_CLOUD_MODE !== "true" || env.ORBIT_CLOUD_WORKER_ENABLED !== "true" ||
      !secret || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return 503;
  const expected = Buffer.from("Bearer " + secret);
  const actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? 200 : 401;
}

export async function runCloudBatch(
  iterate: () => Promise<WorkerIterationResult>,
  now = Date.now,
  maxJobs = 8,
  budgetMs = 60000,
) {
  const started = now();
  let attempted = 0;
  let outcome: WorkerIterationResult | "budget" = "budget";
  while (attempted < maxJobs && now() - started < budgetMs) {
    outcome = await iterate();
    if (outcome !== "processed") break;
    attempted++;
  }
  return { attempted, outcome, durationMs: now() - started };
}
