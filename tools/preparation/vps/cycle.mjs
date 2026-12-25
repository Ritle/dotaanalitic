import {createHash,randomUUID} from 'node:crypto';
import {sql,canonicalContextJson,PreparationAuthority} from '../../../packages/db/dist/index.js';
import {RostersCacheDataSchema} from '../../../packages/contracts/dist/index.js';
import {firstPage,rememberStages} from './discovery.mjs';
import {PreparationPreview} from '../../../apps/api/dist/modules/upcoming/preparation-preview.js';
import {currentStageCheck} from '../../../apps/api/dist/modules/upcoming/stage-check.js';
import {archiveRoles} from './history.mjs';
import {inspectAccountFive} from './account-five.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const fingerprint=selection=>canonicalContextJson({players:selection.players,policy:selection.policyVersion,
  identities:selection.source.identityProofSha256,roles:selection.source.roleProofSha256});

async function claim(tx){
  const [lock]=(await sql`SELECT pg_try_advisory_xact_lock(304091,317) AS held`.execute(tx)).rows;
  if(!lock.held)return {status:'busy'};
  const page=await firstPage(tx);
  if(!page)return {status:'schedule_unavailable'};
  await rememberStages(tx,page);
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until)
    SELECT stage,${page.id},'-infinity'::timestamptz FROM preparation_authority.latest_pins WHERE until_at>now()
    ON CONFLICT(stage) DO NOTHING`.execute(tx);
  const [next]=(await sql`UPDATE preparation_authority.worker_stages SET attempted_at=date_trunc('milliseconds',clock_timestamp()),
    next_at=clock_timestamp()+interval '3 minutes',failure='interrupted'
    WHERE stage=(SELECT s.stage FROM preparation_authority.worker_stages s JOIN preparation_authority.stage_scope a USING(stage)
      WHERE a.watch_until>now() AND s.next_at<=now() ORDER BY s.next_at,s.stage LIMIT 1 FOR UPDATE OF s SKIP LOCKED)
    RETURNING stage,attempted_at,schedule_id,watch_until>clock_timestamp() AS scheduled,extra_id`.execute(tx)).rows;
  if(!next)return {status:'idle'};
  if(!next.scheduled){
    const [pin]=(await sql`SELECT revision FROM preparation_authority.latest_pins
      WHERE stage=${next.stage} AND until_at>clock_timestamp()`.execute(tx)).rows;
    if(!pin)return {status:'idle'};
    next.pin_revision=pin.revision;next.extra_id=null;next.schedule_id=page.id;
  }
  const [shared]=(await sql`SELECT body,digest,fetched_at,recorded_at,failure FROM bo3_watch.rosters
    WHERE stage=${next.stage} ORDER BY recorded_at DESC LIMIT 1`.execute(tx)).rows;
  if(shared&&!shared.failure&&shared.fetched_at<=shared.recorded_at&&shared.recorded_at<=page.checked&&
     shared.fetched_at.getTime()>page.checked.getTime()-240000&&sha(shared.body)===shared.digest)
    next.shared=shared;
  return next;
}

export async function prepareTeam(tx,owner,scope,id,roleTrial){
  const team=scope.providerTeamId;
  // Same serialization point as migration 108. A competing edit either wins
  // before the snapshot or invalidates it through its newer general revision.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('general-team:'||${team}::text,0))`.execute(tx);
  const accountFive=await inspectAccountFive(tx,scope,id);
  if(accountFive){
    const {status,reasons,revision,accounts}=accountFive;
    await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons,account_five_revision)
      VALUES(${scope.tournamentId},${id},${team},${status},${reasons}::text[],${revision})
      ON CONFLICT(stage,provider_team_id) DO UPDATE SET receipt_id=excluded.receipt_id,status=excluded.status,
      reasons=excluded.reasons,account_five_revision=excluded.account_five_revision,decision_revision=NULL,general_revision=NULL,
      stage_check_sha256=NULL,stage_check_receipt_id=NULL,checked_at=clock_timestamp()`.execute(tx);
    if(accounts)await sql`INSERT INTO preparation_authority.history_demand AS d(stage,provider_team_id,accounts)
      VALUES(${scope.tournamentId},${team},${JSON.stringify(accounts)}::jsonb) ON CONFLICT(stage,provider_team_id)
      DO UPDATE SET accounts=excluded.accounts,requested_at=clock_timestamp() WHERE d.accounts<>excluded.accounts`.execute(tx);
    else await sql`DELETE FROM preparation_authority.history_demand WHERE stage=${scope.tournamentId} AND provider_team_id=${team}`.execute(tx);
    return {status,reasons,changed:false};
  }
  const [general]=(await sql`SELECT revision FROM preparation_authority.current_general_lineups WHERE provider_team_id=${team}`.execute(tx)).rows;
  const stageCheck=await currentStageCheck(tx,owner,scope);
  const preview=await new PreparationPreview(tx).inspect(owner,scope,id);
  let {selection,proofs}=preview;
  let {status,reasons}=preview,revision=null,changed=false;
  const authority=new PreparationAuthority(tx,'restricted');
  const current=await authority.current(owner,scope);
  if(current?.origin==='owner'){
    status='review';reasons=['manual_protected'];
  }else{
    const inferred=(await archiveRoles(tx,preview))??(await roleTrial?.(tx,scope,preview));
    if(inferred){
      ({selection,proofs}=inferred);
      status='ready';reasons=[];
    }
  }
  if(status==='ready'&&selection&&proofs){
    if(current&&current.selection.source.fetchedAt>selection.source.fetchedAt){
      status='unavailable';reasons=['source_older_than_decision'];
    }else if(current&&fingerprint(current.selection)===fingerprint(selection)){
      revision=current.revision;
    }else{
      const input={requestId:randomUUID(),scope,expectedRevision:current?.revision??0};
      const saved=await authority.automatic(owner,{...input,selection});
      const evidence=canonicalContextJson({format:'preparation-validation-v1',checkedAt:preview.checkedAt,scope,basis:preview.basis,proofs});
      await sql`INSERT INTO preparation_authority.validation_receipts(owner_id,request_id,input,evidence_text,evidence_sha256)
        VALUES(${owner},${input.requestId},${JSON.stringify(input)}::jsonb,${evidence},${sha(evidence)})`.execute(tx);
      revision=saved.decision.revision;changed=saved.status==='saved';
    }
  }
  // A review can stop at identity checks before inspecting roles. For a ready
  // result require the actual scoped proofs too, never a fallback assignment.
  const checked=stageCheck && (status!=='ready'||(
    proofs?.binding?.source.tournamentId===scope.tournamentId &&
    proofs.binding.revision===stageCheck.bindingRevision &&
    proofs.roles?.scope?.bindingRevision===stageCheck.bindingRevision &&
    proofs.roles.revision===stageCheck.roleRevision
  )) && (await currentStageCheck(tx,owner,scope))?.key===stageCheck.key;
  await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons,decision_revision,general_revision,
      stage_check_sha256,stage_check_receipt_id)
    VALUES(${scope.tournamentId},${id},${team},${status},${reasons}::text[],${revision},${general?.revision??null},
      ${checked?stageCheck.key:null},${checked?id:null})
    ON CONFLICT(stage,provider_team_id) DO UPDATE SET receipt_id=excluded.receipt_id,status=excluded.status,
    stage_check_sha256=excluded.stage_check_sha256,stage_check_receipt_id=excluded.stage_check_receipt_id,
    reasons=excluded.reasons,decision_revision=excluded.decision_revision,general_revision=excluded.general_revision,account_five_revision=NULL,checked_at=clock_timestamp()`.execute(tx);
  if(selection&&(status==='ready'||reasons.length===1&&reasons[0]==='roles_missing')){
    const accounts=JSON.stringify(selection.players.map(p=>p.accountId).sort());
    await sql`INSERT INTO preparation_authority.history_demand AS d(stage,provider_team_id,accounts)
      VALUES(${scope.tournamentId},${team},${accounts}::jsonb) ON CONFLICT(stage,provider_team_id)
      DO UPDATE SET accounts=excluded.accounts,requested_at=clock_timestamp() WHERE d.accounts<>excluded.accounts`.execute(tx);
  }else{
    await sql`DELETE FROM preparation_authority.history_demand WHERE stage=${scope.tournamentId} AND provider_team_id=${team}`.execute(tx);
  }
  return {status,changed,reasons};
}

export async function cycle(db,load,roleTrial){
  if(roleTrial){
    const [target]=(await sql`SELECT current_database() AS name`.execute(db)).rows;
    if(!/^codex_ingest_[a-f0-9]{12}$/.test(target.name))throw Error('role_trial_requires_test_database');
  }
  const task=await db.transaction().execute(claim);
  if(task.status)return task;
  const {stage,attempted_at,shared}=task;
  let snapshot;
  try{
    snapshot=RostersCacheDataSchema.parse(shared?JSON.parse(shared.body):await load(stage));
    if(snapshot.source.endpoint!=='/tournaments/'+stage+'/rosters'||
       shared&&snapshot.source.fetchedAt!==shared.fetched_at.toISOString()||
       new Set(snapshot.data.map(t=>t.providerTeamId)).size!==snapshot.data.length)throw Error('invalid_roster');
  }catch(e){
    const reason=/^source_[a-z_]+$/.test(e.code??'')?e.code:'invalid_roster';
    await sql`UPDATE preparation_authority.worker_stages SET failure=${reason},next_at=clock_timestamp()+interval '15 minutes'
      WHERE stage=${stage} AND attempted_at=${attempted_at}`.execute(db);
    return {status:'failed',stage,reason};
  }
  return db.transaction().execute(async tx=>{
    await sql`SET LOCAL lock_timeout='4s'`.execute(tx);
    await sql`SET LOCAL statement_timeout='15s'`.execute(tx);
    if(task.pin_revision)await sql`SELECT pg_advisory_xact_lock(304091,320)`.execute(tx);
    const [lease]=(await sql`SELECT s.stage FROM preparation_authority.worker_stages s
      JOIN preparation_authority.stage_scope a USING(stage) WHERE s.stage=${stage}
      AND s.attempted_at=${attempted_at} AND s.next_at>clock_timestamp()
      AND CASE WHEN ${task.pin_revision??null}::int IS NULL THEN s.watch_until>clock_timestamp()
        ELSE a.pin_revision=${task.pin_revision??null} AND a.watch_until>clock_timestamp() END FOR UPDATE OF s`.execute(tx)).rows;
    if(!lease)return {status:'lease_expired',stage};
    const actors=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
    if(actors.length!==1)throw Error('invalid_owner');
    const body=JSON.stringify(snapshot),origin=shared?'shared':'pandascore';
    const [receipt]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at,extra_id,pin_revision)
      VALUES(${stage},${task.schedule_id},${origin},${body},${sha(body)},${snapshot.source.fetchedAt},${task.extra_id},${task.pin_revision??null}) RETURNING id`.execute(tx)).rows;
    // Future playoff stages can exist before participants are known. Retain the
    // last decisions but suspend their history subscriptions until revalidated.
    if(!snapshot.data.length){
      await sql`UPDATE preparation_authority.worker_stages SET failure='awaiting_rosters',
        next_at=clock_timestamp()+interval '30 minutes' WHERE stage=${stage}`.execute(tx);
      return {status:'awaiting_rosters',stage,origin};
    }
    const report={status:'completed',stage,origin,teams:snapshot.data.length,ready:0,review:0,unavailable:0,saved:0,reasons:{}};
    const ids=snapshot.data.map(t=>t.providerTeamId).sort();
    for(const providerTeamId of ids){
      const team=await prepareTeam(tx,actors[0].id,{tournamentId:stage,providerTeamId},receipt.id,roleTrial);
      report[team.status]++;
      if(team.changed)report.saved++;
      for(const reason of team.reasons)report.reasons[reason]=(report.reasons[reason]??0)+1;
    }
    await sql`DELETE FROM preparation_authority.history_demand WHERE stage=${stage} AND provider_team_id<>ALL(${ids}::bigint[])`.execute(tx);
    const [done]=(await sql`UPDATE preparation_authority.worker_stages SET failure=NULL,next_at=clock_timestamp()+interval '30 minutes'
      WHERE stage=${stage} AND next_at>clock_timestamp()
      AND clock_timestamp()<${snapshot.source.fetchedAt}::timestamptz+interval '5 minutes' RETURNING stage`.execute(tx)).rows;
    if(!done)throw Error('expired_during_check');
    return report;
  });
}
