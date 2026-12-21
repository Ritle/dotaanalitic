import {createHash,randomUUID} from 'node:crypto';
import {sql,canonicalContextJson,PreparationAuthority} from '../../../packages/db/dist/index.js';
import {ScheduleCacheDataSchema,scheduleFreshnessReason,schedulePageEndpoint,RostersCacheDataSchema} from '../../../packages/contracts/dist/index.js';
import {PreparationPreview} from '../../../apps/api/dist/modules/upcoming/preparation-preview.js';
import {archiveRoles} from './history.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const fingerprint=selection=>canonicalContextJson({players:selection.players,policy:selection.policyVersion,
  identities:selection.source.identityProofSha256,roles:selection.source.roleProofSha256});

async function claim(tx){
  const [lock]=(await sql`SELECT pg_try_advisory_xact_lock(304091,317) AS held`.execute(tx)).rows;
  if(!lock.held)return {status:'busy'};
  const [page]=(await sql`SELECT id,snapshot_text,snapshot_sha256,fetched_at,recorded_at,statement_timestamp() AS checked,
    to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS precise
    FROM schedule_feed.pages ORDER BY fetched_at DESC,id DESC LIMIT 1`.execute(tx)).rows;
  if(!page||sha(page.snapshot_text)!==page.snapshot_sha256)throw Error('schedule_invalid');
  const {data,source}=ScheduleCacheDataSchema.parse(JSON.parse(page.snapshot_text));
  if(source.endpoint!==schedulePageEndpoint(1)||source.fetchedAt!==page.fetched_at.toISOString()||
     page.fetched_at>page.recorded_at||page.recorded_at>page.checked||scheduleFreshnessReason(source.fetchedAt,page.precise))
    return {status:'schedule_unavailable'};
  const stages=new Map();
  for(const match of data){
    if(!match.scheduledAt||Date.parse(match.scheduledAt)<=page.checked.getTime())continue;
    const id=match.tournament.providerTournamentId;
    if(!stages.has(id)||stages.get(id)<match.scheduledAt)stages.set(id,match.scheduledAt);
  }
  // Keep the stage through an overnight Swiss pairing gap. A disappearing stage
  // cannot extend its own lifetime. No dependency on two known opponents.
  for(const [stage,start] of stages){
    await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until)
      VALUES(${stage},${page.id},least(${start}::timestamptz,now()+interval '24 hours')+interval '24 hours')
      ON CONFLICT(stage) DO UPDATE SET schedule_id=excluded.schedule_id,watch_until=excluded.watch_until`.execute(tx);
  }
  const [next]=(await sql`UPDATE preparation_authority.worker_stages SET attempted_at=date_trunc('milliseconds',clock_timestamp()),
    next_at=clock_timestamp()+interval '3 minutes',failure='interrupted'
    WHERE stage=(SELECT stage FROM preparation_authority.worker_stages
      WHERE watch_until>now() AND next_at<=now() ORDER BY attempted_at NULLS FIRST,stage LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING stage,attempted_at,schedule_id`.execute(tx)).rows;
  if(!next)return {status:'idle'};
  const [shared]=(await sql`SELECT body,digest,fetched_at,recorded_at,failure FROM bo3_watch.rosters
    WHERE stage=${next.stage} ORDER BY recorded_at DESC LIMIT 1`.execute(tx)).rows;
  if(shared&&!shared.failure&&shared.fetched_at<=shared.recorded_at&&shared.recorded_at<=page.checked&&
     shared.fetched_at.getTime()>page.checked.getTime()-240000&&sha(shared.body)===shared.digest)
    next.shared=shared;
  return next;
}

async function prepareTeam(tx,owner,scope,id){
  const team=scope.providerTeamId;
  // Same serialization point as migration 108. A competing edit either wins
  // before the snapshot or invalidates it through its newer general revision.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('general-team:'||${team}::text,0))`.execute(tx);
  const [general]=(await sql`SELECT revision FROM preparation_authority.current_general_lineups WHERE provider_team_id=${team}`.execute(tx)).rows;
  const preview=await new PreparationPreview(tx).inspect(owner,scope,id);
  let {selection,proofs}=preview;
  let {status,reasons}=preview,revision=null,changed=false;
  const authority=new PreparationAuthority(tx,'restricted');
  const current=await authority.current(owner,scope);
  if(current?.origin==='owner'){
    status='review';reasons=['manual_protected'];
  }else{
    const inferred=await archiveRoles(tx,preview);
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
  await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons,decision_revision,general_revision)
    VALUES(${scope.tournamentId},${id},${team},${status},${reasons}::text[],${revision},${general?.revision??null})
    ON CONFLICT(stage,provider_team_id) DO UPDATE SET receipt_id=excluded.receipt_id,status=excluded.status,
    reasons=excluded.reasons,decision_revision=excluded.decision_revision,general_revision=excluded.general_revision,checked_at=clock_timestamp()`.execute(tx);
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

export async function cycle(db,load){
  const task=await db.transaction().execute(claim);
  if(task.status)return task;
  const {stage,attempted_at,shared}=task;
  let snapshot;
  try{
    snapshot=RostersCacheDataSchema.parse(shared?JSON.parse(shared.body):await load(stage));
    if(snapshot.source.endpoint!=='/tournaments/'+stage+'/rosters'||!snapshot.data.length||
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
    const [lease]=(await sql`SELECT stage FROM preparation_authority.worker_stages WHERE stage=${stage}
      AND attempted_at=${attempted_at} AND next_at>clock_timestamp() AND watch_until>clock_timestamp() FOR UPDATE`.execute(tx)).rows;
    if(!lease)return {status:'lease_expired',stage};
    const actors=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
    if(actors.length!==1)throw Error('invalid_owner');
    const body=JSON.stringify(snapshot),origin=shared?'shared':'pandascore';
    const [receipt]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
      VALUES(${stage},${task.schedule_id},${origin},${body},${sha(body)},${snapshot.source.fetchedAt}) RETURNING id`.execute(tx)).rows;
    const report={status:'completed',stage,origin,teams:snapshot.data.length,ready:0,review:0,unavailable:0,saved:0,reasons:{}};
    const ids=snapshot.data.map(t=>t.providerTeamId).sort();
    for(const providerTeamId of ids){
      const team=await prepareTeam(tx,actors[0].id,{tournamentId:stage,providerTeamId},receipt.id);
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
