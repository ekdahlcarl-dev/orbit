import { runCloudQueueIteration } from "../lib/cloud-recovery";
import { refreshMergeGates } from "../lib/merge-gates";
import { getDb } from "../lib/db";
import { logger } from "../lib/logger";
import { processWebhook } from "../lib/github/webhooks";
import { GitHubClient } from "../lib/github/client";
import { enqueueDueSchedules, processBuildTrigger } from "../lib/builds";

export type WorkerIterationResult = "idle" | "busy" | "processed";

export async function runWorkerIteration(db = getDb(), github = new GitHubClient(), cloud = false): Promise<WorkerIterationResult> {
  if (cloud || process.env.ORBIT_CLOUD_MODE === "true") return runCloudQueueIteration(db,github);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Serialize worker iterations (including a legacy worker accidentally sharing this DB).
    if (!(await client.query("SELECT pg_try_advisory_xact_lock(270027) AS locked")).rows[0].locked) {
      await client.query("COMMIT"); return "busy";
    }
    // A separate savepoint keeps GitHub outages from blocking build/webhook jobs.
    if ((await client.query("SELECT pg_try_advisory_xact_lock(160016) AS locked")).rows[0].locked) {
      await client.query("SAVEPOINT merge_gates");
      try { await refreshMergeGates(client, github); }
      catch (error) { await client.query("ROLLBACK TO SAVEPOINT merge_gates"); logger.error({ err: error }, "merge gate refresh failed; retry next iteration"); }
    }
    await enqueueDueSchedules(client);
    const result = await client.query(`SELECT id,job_type,payload,attempts FROM job_queue WHERE status='queued' AND available_at<=now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!result.rowCount) { await client.query("COMMIT"); return "idle"; }
    const job = result.rows[0];
    await client.query("UPDATE job_queue SET status='running',attempts=attempts+1,updated_at=now() WHERE id=$1", [job.id]);
    logger.info({ jobId: job.id, jobType: job.job_type }, "worker claimed job");
    await client.query("SAVEPOINT process_job");
    try {
      if (job.job_type === "github.webhook") await processWebhook(client, job.payload.deliveryId, github);
      else if (job.job_type === "build.trigger") await processBuildTrigger(client, github, job.payload);
      else throw new Error(`Unsupported job type: ${job.job_type}`);
      await client.query("UPDATE job_queue SET status='succeeded',updated_at=now() WHERE id=$1", [job.id]);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT process_job");
      await client.query(`UPDATE job_queue SET status=$2,available_at=now()+interval '30 seconds',updated_at=now() WHERE id=$1`, [job.id, job.attempts + 1 >= 3 ? "failed" : "queued"]);
      logger.error({ err: error, jobId: job.id, jobType: job.job_type, payload: job.payload }, "worker job failed");
      logger.warn({ jobId: job.id }, "worker job failed; bounded retry scheduled or exhausted");
    }
    await client.query("COMMIT");
    return "processed";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined); logger.error({ err: error }, "worker iteration failed"); throw error;
  } finally { client.release(); }
}
