# ORB-27 — Cloud feasibility and pilot architecture (increment 1)

Status: proposed, conditional on live pilot verification; 2026-12-29. No resources provisioned, no billing enabled, no production webhook altered.

## Goal and constraints

Personal single-user ORBIT; no additional recurring cost, no AI calls, no dependency on a running Codespace. Aim for 5–15 minute status freshness; never promise a free-tier SLA. Keep the existing dev setup and use a separate cloud database and OAuth/App credentials for the initial fixture.

## Verified provider constraints (public documentation)

| Provider | Finding | Implication |
| --- | --- | --- |
| [Vercel Hobby terms](https://vercel.com/legal/terms) | Personal/non-commercial use only | Do not use for employer/commercial delivery; obtain separate plan approval if use changes. |
| [Vercel Hobby](https://vercel.com/docs/plans/hobby) | Function duration up to 300s on Hobby; usage caps | A daemon is unsuitable; 120s HTTP function with a limited batch, measure function usage. |
| [Legacy Cron](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs) | At most daily on Hobby, hour-level timing | Do not configure legacy cron for 10-minute work. |
| [Vercel Schedules beta](https://vercel.com/changelog/vercel-schedules-is-now-in-public-beta), [migration announcement](https://vercel.com/changelog/vercel-cron-jobs-will-migrate-to-schedules) | Beta on all plans; Hobby 5,000 runs and 500 creations per team per period, excess runs skipped | 10 minutes = 4,464 runs in 31 days; 15 minutes = 2,976; 5 minutes = 8,928, exceeds quota. 15-minute cadence leaves more headroom. Verify actual team usage, schedule authentication, beta eligibility, and timing before enabling. |
| [Supabase Free](https://supabase.com/kb/faqs/platform/free-postgres-for-side-projects), [pausing](https://supabase.com/docs/guides/platform/free-project-pausing) | 500 MB per free database, up to 2 active projects, possible inactivity pause after 7 days | Separate database; monitor size and pause; do not rely on free-tier availability. |
| [Supabase connection options](https://supabase.com/docs/guides/database/connecting-to-postgres) | Shared IPv4 transaction pooler for serverless; session pooler for migrations | Use TLS with provider CA verification. Keep runtime pool small; avoid named prepared statements/session-level state. Migrations use separate privileged credentials against the session pooler. Verify pgvector and schema grants. |
| [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage), [schedule event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) | Standard hosted runners free in public repositories; cron may be delayed or disabled on inactive public repositories | Alternative manual/recovery caller only, after validating terms/quotas. Avoid continuous Actions usage as an implicit free service. |

Prefer Vercel web/API + Supabase Postgres and authenticated Vercel Schedules, pending approval of personal use and a real sandbox. If Schedules is unavailable, manual invocation and honest stale status are the fallback until a compliant scheduler is approved. No paid fallback automatically.

## Source audit / increment 1

- Next.js App Router already has OAuth, session/RBAC, health, signed webhook receiver; cloud OAuth now optionally restricts immutable GitHub user ID at session creation and read. Still provision owner role + repository grant explicitly; never auto-promote.
- Durable PostgreSQL queue already commits the job state and domain changes in one transaction. FOR UPDATE SKIP LOCKED, savepoints and bounded retries exist; worker iteration now shared by CLI and HTTP, with a transaction advisory lock for overlapping invocations and cloud-local SQL timeouts.
- New opt-in POST /api/internal/worker authenticates a dedicated random bearer secret using constant-time comparison. It attempts up to 8 jobs, stops starting iterations after 60s, caps upstream requests with a 90s absolute deadline, has 120s configured host maximum. Attempted does not mean succeeded; an iteration can finish a job as queued or failed. The time budget is not a hard in-process deadline; database operations can still outlast it. No schedule automatically installed. No request-body parameters accepted.
- GitHub artifact references are retained in PostgreSQL; local object storage exists but no active caller was found. Do not rely on local filesystem persistence. A cloud artifact storage driver is a separate acceptance item if required.
- Existing merge gate refresh can call external GitHub APIs inside transactions and works on a 30s refresh interval locally. Cloud cadence is much slower; **do not use cloud pilot as an enforcing merge gate** until stale/expired evidence invalidates checks promptly under outages.
- A crash after external dispatch succeeds but before database commit can duplicate workflow dispatch on retry; transaction rollback alone does not provide external exactly-once. Implement durable dispatch intent/ambiguous-outcome reconciliation before enabling unattended production dispatch.
- Missing workflow_run events are not currently reconciled; exact run-ID/ref/SHA correlation must be preserved, and evidence must never be invented from ambiguous matches. ORB-16 recorded build 36 recovery and subsequent smoke-test success, but cloud missed-event recovery still needs implementation.
- Existing schedule catch-up can enqueue old slots after downtime; define skipped-slot policy before production. Need persistent tick/last successful reconciliation status, stale badge, quota checks, backup and restore, and bounded connection and query recovery tests.

## Pilot setup outline (not yet executed)

1. Verify account free-tier eligibility, available project slot and usage headroom. Create separate sandbox GitHub App/OAuth configuration without redirecting the existing development webhook. No billing-enabled resources.
2. Create free database with pgvector, use TLS and migrate through privileged session connection. Apply least-privilege runtime grants; confirm schemas/data are not exposed through public Supabase Data API roles. Never copy production credentials or data into previews.
3. Deploy approved branch to Vercel with runtime secrets, ORBIT_ENV=production, ORBIT_CLOUD_MODE=true, ORBIT_CLOUD_OWNER_ID=<numeric owner ID> and HTTPS ORBIT_PUBLIC_URL; add OAuth credentials, session secret, GitHub App private key and webhook secret. Keep worker disabled initially. Omit AI provider keys and explicitly select demo mode where needed.
4. Sign in as owner, provision admin/grant, check that another identity is rejected. Test signed webhooks to separate fixture. Generate a random secret (e.g. openssl rand -hex 32); store server-side as ORBIT_CLOUD_WORKER_SECRET; enable ORBIT_CLOUD_WORKER_ENABLED only for controlled test. Invoke worker using authenticated POST from a trusted process. Never put bearer secret in a URL, command history or public logs.
5. Before recurring invocation: implement and test missed-event reconciliation, ambiguous dispatch handling, persistent freshness status, and safe merge-gate expiration policy. Confirm schedule authentication supported by selected provider; use the same secret authorization or an independently verified equivalent. Enable 10–15 minute cadence only after measured quota headroom and explicit rollout approval. Keep separate database and do not run old and new workers concurrently outside controlled tests.
6. Verify Codespaces-off operation, end-to-end exact artifact/SHA evidence, simulated interrupted work and missed webhook, database backup/restore, rollback, quota and no costs. Document measured freshness and limits. Rollback: disable schedule/worker, revert approved webhook only if changed, revoke pilot secrets, restore verified DB backup.

No production readiness claim is made by this increment.

## Step 2 — recovery and freshness safeguards

- Apply migration 018 before running a cloud worker. The worker persists a dispatch intent before the GitHub request. GitHub must return the exact workflow run ID; missing/ambiguous acknowledgments and interrupted dispatches are quarantined. No auto-resend; inspect the GitHub Actions history before issuing a replacement manual build.
- Exact run ID, repository, head repository, workflow, ref, commit SHA, event and attempt are validated. A ref that moves between validation and dispatch fails lineage verification. Annotated tags or other refs GitHub cannot verify are not qualified.
- The worker checks up to four known runs per tick, with a five-minute per-run cooldown, and revisits recent (24-hour) terminal runs. A bounded scan of the most recent 100 app deliveries requests up to three failed push/workflow-run replays per five minutes for active, allowlisted repositories. One request per GUID; failed or unconfirmed replays need operator review. It does not reconstruct events beyond GitHub's available delivery history or recover missed installation changes automatically. Delivery receipt remains subject to signature and identity checks.
- Stale/unknown confidence is explicitly shown in the cloud dashboard. Unverified runs, sync failures, old snapshots, expired evidence and reruns do not present current confidence. Historic terminal runs outside the poll window remain historical. Cloud artifacts require immutable SHA-256 digests; evidence is not inferred from artifact names. Native evidence ingestion is not qualified in this pilot; explicit evidence ingestion remains available.
- The cloud worker does not publish enforcing merge checks. Use an isolated fixture repository/database, not a protected production branch. No scheduler or cloud worker is enabled by this change.

## Pilot TLS qualification

Use the Supabase CA certificate downloaded from the isolated project Database Settings; save its PEM contents as server-only `ORBIT_DATABASE_CA_PEM` in the relevant Vercel environment. Keep `DATABASE_URL` on `sslmode=verify-full`. The app passes the explicit CA to node-postgres with certificate verification enabled (removing the URI SSL mode only to avoid overriding the SSL object). Cloud health requires migration 018 in the runtime search path, not just a successful connection. Never use `rejectUnauthorized=false` or downgrade TLS to resolve a trust-chain error.
