import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { exactRunMatches, workflowStatus, reconcileCloudRun, runCloudQueueIteration, recoverCloudWebhooks } from "./cloud-recovery";
import type { GitHubClient, WorkflowRunDetails } from "./github/client";
import { getDashboard } from "./dashboard";

const sha="a".repeat(40);
const run:WorkflowRunDetails={id:123,workflow_id:7,head_sha:sha,head_branch:"main",status:"completed",conclusion:"success",event:"workflow_dispatch",run_attempt:1,repository:{id:5},head_repository:{id:5}};
test("cloud run correlation requires full lineage, never matches by SHA only",()=>{
  const build={id:"1",repository_id:"5",installation_id:"10",workflow_id:"7",github_run_id:"123",ref:"heads/main",commit_sha:sha,cloud_run_attempt:null};
  assert.ok(exactRunMatches(build,run));
  for (const invalid of [{id:124},{head_sha:"b".repeat(40)},{head_branch:"other"},{workflow_id:8},{repository:{id:6}},{head_repository:null},{event:"push"},{run_attempt:0}]) {
    assert.equal(exactRunMatches(build,{...run,...invalid}),false);
  }
  assert.equal(workflowStatus(run),"succeeded");
  assert.equal(workflowStatus({...run,conclusion:"cancelled"}),"canceled");
  assert.equal(workflowStatus({...run,conclusion:"failure"}),"failed");
});
test("PostgreSQL cloud recovery: committed intent, duplicate suppression, exact polling, quarantine, signed replay claims", {skip:!process.env.DATABASE_URL}, async()=>{
  const schema="cloud_test_"+randomUUID().replaceAll("-","");
  const admin=new Pool({connectionString:process.env.DATABASE_URL});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Pool({connectionString:process.env.DATABASE_URL,options:`-c search_path=${schema},public`});
  let posts=0, replays=0, uncertain=false, observed=run;
  const github={
    validate:async()=>({refSha:sha}),
    dispatchWithRunId:async()=>{
      posts++;
      const intent=await db.query("SELECT state FROM cloud_dispatch_intents ORDER BY build_run_id DESC LIMIT 1");
      assert.equal(intent.rows[0].state,"dispatching");
      if(uncertain)throw new Error("lost acknowledgment");
      return 123;
    },
    workflowRun:async()=>observed,
    workflowArtifacts:async()=>[],
    recentAppDeliveries:async()=>[
      {id:110,guid:"failed-push",event:"push",installation_id:10,repository_id:5,status_code:503,delivered_at:new Date().toISOString()},
      {id:111,guid:"offscope",event:"push",installation_id:10,repository_id:6,status_code:500,delivered_at:new Date().toISOString()},
    ],
    redeliverAppDelivery:async()=>{replays++;},
  } as unknown as GitHubClient;
  try {
    for(const f of ["001_init","002_github_onboarding","003_build_orchestration","004_artifact_evidence","005_static_analysis","006_confidence_engine","007_component_tests","008_system_tests","015_webhook_fingerprints","018_cloud_recovery"])
      await db.query(await readFile("db/migrations/"+f+".sql","utf8"));
    await db.query("INSERT INTO github_repositories(repository_id,installation_id,full_name,default_ref,workflow_id,workflow_path,enabled) VALUES(5,10,'test/repo','heads/main',7,'.github/workflows/build.yml',true)");
    const enqueue=async(key:string)=>db.query("INSERT INTO job_queue(job_type,payload) VALUES('build.trigger',$1)",[{repositoryId:5,installationId:10,triggerType:"manual",triggerKey:key,requestedBy:"test"}]);
    await enqueue("first");
    assert.equal(await runCloudQueueIteration(db,github),"processed");
    await enqueue("first");
    await runCloudQueueIteration(db,github);
    assert.equal(posts,1);
    assert.equal(await reconcileCloudRun(db,github),"processed");
    const verified=(await db.query("SELECT * FROM build_runs WHERE trigger_key='first'")).rows[0];
    assert.equal(verified.status,"succeeded");
    assert.ok(verified.cloud_sync_verified_at);
    await db.query("INSERT INTO artifacts(digest_algorithm,digest,name,build_run_id,repository_id,commit_sha) VALUES('sha256',$1,'binary',$2,5,$3)",["c".repeat(64),verified.id,sha]);
    assert.equal(await reconcileCloudRun(db,github),"idle");
    observed={...run,head_sha:"b".repeat(40)};
    await db.query("UPDATE build_runs SET cloud_sync_attempted_at=now()-interval '6 minutes'");
    await reconcileCloudRun(db,github);
    assert.equal((await db.query("SELECT cloud_sync_error FROM build_runs")).rows[0].cloud_sync_error,"lineage-mismatch");
    uncertain=true;
    await enqueue("ambiguous");
    await runCloudQueueIteration(db,github);
    await enqueue("ambiguous");
    await runCloudQueueIteration(db,github);
    assert.equal(posts,2);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM cloud_dispatch_intents WHERE state='uncertain'")).rows[0].n,1);
    // Simulate process loss after committing the dispatch intent.
    await db.query("UPDATE cloud_dispatch_intents SET state='dispatching',updated_at=now()-interval '4 minutes' WHERE state='uncertain'");
    await db.query("UPDATE job_queue SET status='running' WHERE id IN (SELECT job_id FROM cloud_dispatch_intents WHERE state='dispatching')");
    await runCloudQueueIteration(db,github);
    assert.equal(posts,2);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM cloud_dispatch_intents WHERE state='uncertain'")).rows[0].n,1);
    assert.equal(await recoverCloudWebhooks(db,github),1);
    await db.query("UPDATE cloud_webhook_scan SET attempted_at=now()-interval '6 minutes'");
    assert.equal(await recoverCloudWebhooks(db,github),0);
    assert.equal(replays,1);
    const previous=process.env.ORBIT_CLOUD_MODE;
    process.env.ORBIT_CLOUD_MODE="true";
    try {
      const dashboard=await getDashboard(db,{repositoryId:5});
      assert.equal(dashboard.cloudSync.uncertain_dispatches,1);
      assert.equal(dashboard.cloudSync.outstanding_replays,1);
      assert.ok(dashboard.cloudSync.last_verified_at);
      assert.equal(dashboard.artifacts[0].confidence_is_stale,true);
    } finally { if(previous===undefined)delete process.env.ORBIT_CLOUD_MODE;else process.env.ORBIT_CLOUD_MODE=previous; }
  } finally {await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
