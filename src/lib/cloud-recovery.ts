import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { GitHubClient, type WorkflowRunDetails } from "./github/client";
import { idSchema } from "./github/security";
import { transaction } from "./github/store";
import { logger } from "./logger";
import { registerArtifact } from "./evidence";
import { recalculateConfidence } from "./confidence";
import { processWebhook } from "./github/webhooks";

const triggerSchema = z.object({
  repositoryId: idSchema, installationId: idSchema,
  triggerType: z.enum(["manual", "schedule", "push"]),
  triggerKey: z.string().min(1).max(512), requestedBy: z.string().min(1).max(255),
}).strict();
type Dispatch = { jobId: number; buildId: number; installationId: number; repositoryId: number; workflowId: number; ref: string };
type Job = { id: string; job_type: string; payload: unknown; attempts: number };
type Build = { id: string; repository_id: string; installation_id: string; workflow_id: string; github_run_id: string; ref: string; commit_sha: string; cloud_run_attempt: number | null };
type Outcome = "idle" | "busy" | "processed";

async function locked(client: PoolClient) {
  await client.query("SET LOCAL statement_timeout = '10000ms'");
  await client.query("SET LOCAL lock_timeout = '3000ms'");
  return (await client.query("SELECT pg_try_advisory_xact_lock(270027) AS locked")).rows[0].locked === true;
}

async function audit(client: PoolClient, action: string, dispatch: Dispatch, extra: object = {}) {
  await client.query("INSERT INTO github_audit(actor,action,installation_id,repository_id,after_value) VALUES('orbit.cloud',$1,$2,$3,$4)",
    [action, dispatch.installationId, dispatch.repositoryId, { buildRunId: dispatch.buildId, jobId: dispatch.jobId, ...extra }]);
}

/** A crashed dispatch might already have reached GitHub. Quarantine, never resend. */
export async function recoverInterruptedDispatches(client: PoolClient) {
  const recovered = await client.query(`UPDATE cloud_dispatch_intents SET state='uncertain',updated_at=now()
    WHERE state='dispatching' AND updated_at < now()-interval '3 minutes' RETURNING build_run_id,job_id`);
  for (const row of recovered.rows) {
    await client.query("UPDATE job_queue SET status='failed',updated_at=now() WHERE id=$1 AND status='running'", [row.job_id]);
    await client.query("UPDATE build_runs SET status='failed',completed_at=now(),updated_at=now() WHERE id=$1 AND github_run_id IS NULL", [row.build_run_id]);
    const build = (await client.query("SELECT installation_id,repository_id FROM build_runs WHERE id=$1", [row.build_run_id])).rows[0];
    await audit(client, "build.dispatch_uncertain", { jobId: Number(row.job_id), buildId: Number(row.build_run_id), installationId: Number(build.installation_id), repositoryId: Number(build.repository_id), workflowId: 0, ref: "" }, { reason: "interrupted" });
  }
}

/** Coalesce missed schedule slots: one build per due repository, not a catch-up storm. */
async function enqueueCloudSchedules(client: PoolClient) {
  const due = await client.query(`SELECT repository_id,installation_id,next_scheduled_at,schedule_interval_minutes
    FROM github_repositories WHERE enabled AND access_status='active' AND schedule_interval_minutes IS NOT NULL
    AND next_scheduled_at<=now() ORDER BY next_scheduled_at LIMIT 20 FOR UPDATE SKIP LOCKED`);
  for (const row of due.rows) {
    const payload = { repositoryId: Number(row.repository_id), installationId: Number(row.installation_id), triggerType: "schedule",
      triggerKey: `schedule:${row.repository_id}:${new Date(row.next_scheduled_at).toISOString()}`, requestedBy: "orbit.scheduler" };
    await client.query("INSERT INTO job_queue(job_type,payload) VALUES('build.trigger',$1)", [payload]);
    await client.query("UPDATE github_repositories SET next_scheduled_at=now()+make_interval(mins=>schedule_interval_minutes),updated_at=now() WHERE repository_id=$1", [row.repository_id]);
  }
}

/** Validation is read-only and retryable; intent and job state commit before any dispatch. */
async function prepareDispatch(client: PoolClient, github: GitHubClient, job: Job): Promise<Dispatch | null> {
  const p = triggerSchema.parse(job.payload);
  const old = await client.query("SELECT id FROM build_runs WHERE trigger_key=$1", [p.triggerKey]);
  if (old.rowCount) return null;
  const config = (await client.query(`SELECT * FROM github_repositories WHERE repository_id=$1 AND installation_id=$2
    AND enabled AND access_status='active' FOR UPDATE`, [p.repositoryId, p.installationId])).rows[0];
  if (!config) throw new Error("Repository build disabled or revoked");
  const workflowId = Number(config.workflow_id), ref = String(config.default_ref);
  const validated = await github.validate(p.installationId, p.repositoryId, ref, workflowId);
  if (!/^[a-f0-9]{40}$/i.test(validated.refSha)) throw new Error("GitHub ref SHA invalid");
  const inserted = await client.query(`INSERT INTO build_runs(repository_id,installation_id,workflow_id,trigger_type,trigger_key,ref,commit_sha,requested_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(trigger_key) DO NOTHING RETURNING id`,
    [p.repositoryId,p.installationId,workflowId,p.triggerType,p.triggerKey,ref,validated.refSha,p.requestedBy]);
  if (!inserted.rowCount) return null;
  const d = { jobId: Number(job.id), buildId: Number(inserted.rows[0].id), repositoryId: p.repositoryId, installationId: p.installationId, workflowId, ref };
  await client.query("INSERT INTO cloud_dispatch_intents(build_run_id,job_id,state) VALUES($1,$2,'dispatching')", [d.buildId,d.jobId]);
  await audit(client, "build.dispatch_intent", d);
  return d;
}

async function finishDispatch(db: Pool, d: Dispatch, runId: number | null) {
  await transaction(db, async client => {
    await client.query("SET LOCAL statement_timeout = '10000ms'");
    const intent = (await client.query("SELECT state FROM cloud_dispatch_intents WHERE build_run_id=$1 FOR UPDATE", [d.buildId])).rows[0];
    if (intent?.state !== "dispatching") return; // already quarantined; no resurrection
    if (runId !== null) {
      await client.query("UPDATE build_runs SET github_run_id=$2,updated_at=now() WHERE id=$1 AND github_run_id IS NULL", [d.buildId,runId]);
      await client.query("UPDATE cloud_dispatch_intents SET state='confirmed',updated_at=now() WHERE build_run_id=$1", [d.buildId]);
      await client.query("UPDATE job_queue SET status='succeeded',updated_at=now() WHERE id=$1", [d.jobId]);
      await audit(client, "build.dispatched", d, { githubRunId: runId });
    } else {
      await client.query("UPDATE cloud_dispatch_intents SET state='uncertain',updated_at=now() WHERE build_run_id=$1", [d.buildId]);
      await client.query("UPDATE build_runs SET status='failed',completed_at=now(),updated_at=now() WHERE id=$1", [d.buildId]);
      await client.query("UPDATE job_queue SET status='failed',updated_at=now() WHERE id=$1", [d.jobId]);
      await audit(client, "build.dispatch_uncertain", d, { reason: "missing-acknowledgment" });
    }
  });
}

export async function runCloudQueueIteration(db: Pool, github: GitHubClient): Promise<Outcome> {
  const prepared = await transaction(db, async client => {
    if (!await locked(client)) return { outcome: "busy" as const };
    await recoverInterruptedDispatches(client);
    await enqueueCloudSchedules(client);
    const job = (await client.query(`SELECT id,job_type,payload,attempts FROM job_queue WHERE status='queued'
      AND available_at<=now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0] as Job | undefined;
    if (!job) return { outcome: "idle" as const };
    await client.query("UPDATE job_queue SET status='running',attempts=attempts+1,updated_at=now() WHERE id=$1", [job.id]);
    await client.query("SAVEPOINT cloud_job");
    try {
      if (job.job_type === "build.trigger") {
        const dispatch = await prepareDispatch(client, github, job);
        if (dispatch) return { outcome: "processed" as const, dispatch };
      } else if (job.job_type === "github.webhook") {
        const payload = z.object({ deliveryId: z.string().min(1) }).parse(job.payload);
        // Workflow events are hints only: exact-ID polling is authoritative.
        await processWebhook(client, payload.deliveryId, github, true);
      } else throw new Error("Unsupported job");
      await client.query("UPDATE job_queue SET status='succeeded',updated_at=now() WHERE id=$1", [job.id]);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT cloud_job");
      await client.query("UPDATE job_queue SET status=$2,available_at=now()+interval '30 seconds',updated_at=now() WHERE id=$1",
        [job.id, job.attempts+1>=3?"failed":"queued"]);
      logger.error({ err: error, jobId: job.id }, "cloud queue job failed");
    }
    return { outcome: "processed" as const };
  });
  if ("dispatch" in prepared && prepared.dispatch) {
    const d = prepared.dispatch;
    let runId: number | null = null;
    try { runId = await github.dispatchWithRunId(d.installationId,d.repositoryId,d.workflowId,d.ref); }
    catch (error) { logger.error({ err:error, buildId:d.buildId }, "cloud dispatch acknowledgment uncertain"); }
    // Failure to persist the acknowledgment leaves the durable intent, never a retryable dispatch.
    await finishDispatch(db,d,runId);
  }
  return prepared.outcome;
}

export function exactRunMatches(build: Build, run: WorkflowRunDetails): boolean {
  return Number(build.github_run_id) === run.id && Number(build.repository_id) === run.repository?.id &&
    Number(build.repository_id) === run.head_repository?.id && Number(build.workflow_id) === run.workflow_id &&
    build.commit_sha === run.head_sha && build.ref.replace(/^(heads|tags)\//, "") === run.head_branch &&
    run.event === "workflow_dispatch" && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}
export function workflowStatus(run: WorkflowRunDetails) {
  if (run.status !== "completed") return run.status === "in_progress" ? "running" : "queued";
  return run.conclusion === "success" ? "succeeded" : run.conclusion === "cancelled" ? "canceled" : "failed";
}

/** Check at most one known run per iteration; never guess a run from a shared SHA. */
export async function reconcileCloudRun(db: Pool, github: GitHubClient): Promise<Outcome> {
  return transaction(db, async client => {
    if (!await locked(client)) return "busy";
    const build = (await client.query(`SELECT b.* FROM build_runs b JOIN github_repositories r ON r.repository_id=b.repository_id
      AND r.installation_id=b.installation_id AND r.access_status='active'
      WHERE b.github_run_id IS NOT NULL AND (b.status IN ('queued','running') OR b.requested_at>now()-interval '24 hours' OR b.cloud_sync_error IS NOT NULL)
        AND (b.cloud_sync_attempted_at IS NULL OR b.cloud_sync_attempted_at<=now()-interval '5 minutes')
      ORDER BY b.cloud_sync_attempted_at NULLS FIRST,b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED`)).rows[0] as Build | undefined;
    if (!build) return "idle";
    await client.query("UPDATE build_runs SET cloud_sync_attempted_at=now() WHERE id=$1", [build.id]);
    await client.query("SAVEPOINT cloud_reconcile");
    let errorCode = "upstream-unavailable";
    try {
      const run = await github.workflowRun(Number(build.installation_id),Number(build.repository_id),Number(build.github_run_id));
      if (!exactRunMatches(build,run)) {
        await client.query("UPDATE build_runs SET status='failed',cloud_sync_error='lineage-mismatch',completed_at=now(),updated_at=now() WHERE id=$1", [build.id]);
        return "processed";
      }
      // Never let an older attempt overwrite a newer recorded observation.
      if (build.cloud_run_attempt !== null && run.run_attempt < build.cloud_run_attempt) throw new Error("Older workflow attempt");
      const status = workflowStatus(run);
      if (status === "succeeded" && build.cloud_run_attempt !== run.run_attempt) {
        errorCode = "artifact-unavailable";
        const sources = await github.workflowArtifacts(Number(build.installation_id),Number(build.repository_id),run.id);
        for (const source of sources.filter(a => !a.name.startsWith("orbit-evidence-"))) {
          const digest = source.digest?.match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase();
          if (!digest) throw new Error("Artifact missing immutable digest");
          const artifact = await registerArtifact(client,{buildRunId:Number(build.id),digest,name:source.name,mediaType:"application/zip",sizeBytes:source.size_in_bytes,storageRef:source.archive_download_url});
          // Do not infer passing L1/L2 reports from artifact names. Existing evidence APIs remain authoritative.
          await recalculateConfidence(client,Number(artifact.id));
        }
      }
      await client.query(`UPDATE build_runs SET status=$2,cloud_sync_verified_at=now(),cloud_sync_error=NULL,
        cloud_run_attempt=CASE WHEN $2 IN ('succeeded','failed','canceled') THEN $3 ELSE cloud_run_attempt END,
        started_at=CASE WHEN $2='running' THEN COALESCE(started_at,now()) ELSE started_at END,
        completed_at=CASE WHEN $2 IN ('succeeded','failed','canceled') THEN COALESCE(completed_at,now()) ELSE NULL END,
        updated_at=now() WHERE id=$1`, [build.id,status,run.run_attempt]);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT cloud_reconcile");
      await client.query("UPDATE build_runs SET cloud_sync_error=$2 WHERE id=$1", [build.id,errorCode]);
      logger.error({ err:error, buildId:build.id }, "cloud reconciliation failed");
    }
    return "processed";
  });
}

/** Recover failed push/workflow deliveries via the signed receiver, never by injecting a payload.
 * Only onboarded repositories and allowlisted installations; one replay per GUID, max 3 per scan.
 */
export async function recoverCloudWebhooks(db: Pool, github: GitHubClient) {
  const claimed = await db.query(`INSERT INTO cloud_webhook_scan(singleton,attempted_at) VALUES(true,now())
    ON CONFLICT(singleton) DO UPDATE SET attempted_at=now()
    WHERE cloud_webhook_scan.attempted_at<now()-interval '5 minutes' RETURNING singleton`);
  if (!claimed.rowCount) return 0;
  try {
    const deliveries = await github.recentAppDeliveries();
    const seen = new Set<string>();
    let requested = 0;
    for (const row of deliveries.sort((a,b)=>Date.parse(b.delivered_at)-Date.parse(a.delivered_at))) {
      if (seen.has(row.guid)) continue;
      seen.add(row.guid);
      if (requested >= 3 || row.status_code >= 200 && row.status_code < 300 ||
          !["push","workflow_run"].includes(row.event) || !row.installation_id || !row.repository_id ||
          !/^[a-zA-Z0-9-]{1,100}$/.test(row.guid) || !Number.isSafeInteger(row.id)) continue;
      const claim = await db.query(`INSERT INTO cloud_webhook_replays(guid,delivery_id,installation_id,repository_id)
        SELECT $1,$2,$3,$4 WHERE EXISTS(SELECT 1 FROM github_repositories WHERE installation_id=$3 AND repository_id=$4 AND access_status='active')
        AND NOT EXISTS(SELECT 1 FROM github_deliveries WHERE delivery_id=$1)
        ON CONFLICT DO NOTHING RETURNING guid`, [row.guid,row.id,row.installation_id,row.repository_id]);
      if (!claim.rowCount) continue;
      requested++;
      try {
        await github.redeliverAppDelivery(row.id);
        await db.query("UPDATE cloud_webhook_replays SET accepted_at=now() WHERE guid=$1",[row.guid]);
      } catch (error) { logger.error({err:error,deliveryId:row.id},"Webhook replay unconfirmed"); }
    }
    await db.query("UPDATE cloud_webhook_scan SET verified_at=now() WHERE singleton");
    return requested;
  } catch (error) { logger.error({err:error},"Webhook recovery scan failed"); return 0; }
}
