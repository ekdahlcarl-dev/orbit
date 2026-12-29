import { authorizeCloudWorker, runCloudBatch } from "@/lib/cloud-worker";
import { reconcileCloudRun, recoverCloudWebhooks } from "@/lib/cloud-recovery";
import { getDb } from "@/lib/db";
import { GitHubClient } from "@/lib/github/client";
import { logger } from "@/lib/logger";
import { runWorkerIteration } from "@/worker/iteration";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: Request) {
  const status = authorizeCloudWorker(request.headers.get("authorization"));
  if (status !== 200) return Response.json({ error: status === 401 ? "Unauthorized" : "Worker disabled" }, { status, headers: { "Cache-Control": "no-store" } });
  // An absolute upstream deadline complements the client's per-request timeout.
  const deadline = AbortSignal.timeout(90000);
  const transport: typeof fetch = (input, init) => fetch(input, {
    ...init,
    signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]),
  });
  const github = new GitHubClient(transport);
  try {
    // Reconcile and drain in bounded independent batches. The same absolute transport deadline applies.
    const reconciliation = await runCloudBatch(() => reconcileCloudRun(getDb(), github), Date.now, 4, 25000);
    const replayRequests = await recoverCloudWebhooks(getDb(), github);
    const result = await runCloudBatch(() => runWorkerIteration(getDb(), github, true), Date.now, 8, 35000);
    logger.info(result, "cloud worker tick completed");
    return Response.json({ ...result, reconciliation, replayRequests }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error({ err: error }, "cloud worker tick failed");
    return Response.json({ error: "Worker iteration failed" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
