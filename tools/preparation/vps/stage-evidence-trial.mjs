// Bundle this entry separately. It never requests fresh rosters or provider data.
import assert from 'node:assert/strict';
import {createDatabase,sql,PreparationAuthority} from '../../../packages/db/dist/index.js';
import {prepareTeam} from './cycle.mjs';
import {refreshHistory} from './history.mjs';
import {createHash} from 'node:crypto';

// Only the independently supplied owner template is authoritative. Never populate
// it from a diagnostic projection. Synthetic receipts live inside a rolled-back transaction.
async function checkConfirmation(db,owner,scope,id,run){
 const {tournamentId:stage,providerTeamId:team}=scope;
 const authority=new PreparationAuthority(db,'restricted');
 const general=async()=> (await sql`SELECT revision,lineup,roles_confirmed_at
   FROM preparation_authority.current_general_lineups WHERE provider_team_id=${team}`.execute(db)).rows[0];
 const template=await general();
 assert.ok(template?.roles_confirmed_at&&template.lineup?.length===5,'owner_template_required');
 assert.equal(await authority.current(owner,scope),null,'existing_stage_decision');
 const first=await run();
 assert.deepEqual(first,{status:'ready',changed:true,reasons:[]});
 const saved=await authority.current(owner,scope);
 assert.equal(saved?.origin,'automatic');
 assert.equal(saved.revision,1);
 const players=saved.selection.players.map(({providerPlayerId,accountId,rolePos})=>
   ({providerPlayerId,accountId,role:rolePos})).sort((a,b)=>a.role-b.role);
 assert.deepEqual(players,template.lineup);
 const [proof]=(await sql`SELECT v.evidence_text::jsonb#>>'{proofs,roles,id}' AS source,
   v.evidence_text::jsonb#>>'{proofs,roles,revision}' AS revision
   FROM preparation_authority.requests r JOIN preparation_authority.validation_receipts v USING(owner_id,request_id)
   WHERE r.owner_id=${owner} AND r.tournament_id=${stage} AND r.provider_team_id=${team} AND r.revision=1`.execute(db)).rows;
 assert.deepEqual(proof,{source:'general:'+team,revision:String(template.revision)});
 const repeat=await run();
 assert.deepEqual(repeat,{status:'ready',changed:false,reasons:[]});
 const rollback=new Error('rollback_synthetic_rosters');
 const results=[];
 await assert.rejects(db.transaction().execute(async tx=>{
  const [roster]=(await sql`SELECT body FROM preparation_authority.worker_rosters
     WHERE id=${id} AND stage=${stage}`.execute(tx)).rows;
  const snapshot=JSON.parse(roster.body);
  const players=snapshot.data.find(t=>t.providerTeamId===team).players;
  assert.equal(players.length,5);
  players.reverse();
  for(const replace of [false,true]){
   if(replace){
    const spare='99999001';
    assert(!snapshot.data.some(t=>t.players.some(p=>p.providerPlayerId===spare)));
    players[0].providerPlayerId=spare;
   }
   const [stamp]=(await sql`SELECT clock_timestamp() AS now`.execute(tx)).rows;
   snapshot.source.fetchedAt=stamp.now.toISOString();
   snapshot.source.payloadSha256=createHash('sha256').update('synthetic-'+JSON.stringify(snapshot.data)).digest('hex');
   const body=JSON.stringify(snapshot);
   const [fake]=(await sql`INSERT INTO preparation_authority.worker_rosters
     (stage,schedule_id,origin,body,digest,fetched_at,extra_id,pin_revision)
     SELECT stage,schedule_id,origin,${body},${createHash('sha256').update(body).digest('hex')},
       ${stamp.now},extra_id,pin_revision FROM preparation_authority.worker_rosters WHERE id=${id}
     RETURNING id::text`.execute(tx)).rows;
   const check=await prepareTeam(tx,owner,scope,fake.id);
   assert.deepEqual(check,replace?{status:'review',changed:false,reasons:['shared_accounts_changed']}:repeat);
   const [state]=(await sql`SELECT decision_revision,EXISTS(SELECT 1 FROM preparation_authority.history_demand
      WHERE stage=${stage} AND provider_team_id=${team}) AS demand FROM preparation_authority.worker_results
      WHERE stage=${stage} AND provider_team_id=${team} AND receipt_id=${fake.id}`.execute(tx)).rows;
   assert.deepEqual(state,{decision_revision:replace?null:1,demand:!replace});
   assert.deepEqual(await new PreparationAuthority(tx,'restricted').current(owner,scope),saved);
   results.push(check);
  }
  throw rollback;
 }),e=>e===rollback);
 assert.deepEqual(await general(),template);
 assert.deepEqual(await authority.current(owner,scope),saved);
 const [restored]=(await sql`SELECT receipt_id::text,status,decision_revision,general_revision
    FROM preparation_authority.worker_results WHERE stage=${stage} AND provider_team_id=${team}`.execute(db)).rows;
 assert.deepEqual(restored,{receipt_id:id,status:'ready',decision_revision:1,general_revision:template.revision});
 return {first,repeat,proof,revision:saved.revision,synthetic:{reordered:results[0],replacement:results[1],rolledBack:true}};
}

export async function rehearseStage(db,archive,name,scope,expected){
 if(!/^prep_trial_[a-f0-9]{16}$/.test(name))throw Error('wrong_trial');
 const [context]=(await sql`SELECT current_database() AS database,current_user AS actor,
    has_table_privilege('player_account_evidence','INSERT') AS can_bind,
    has_table_privilege('provider_player_links','INSERT') AS can_link,
    has_column_privilege('app_users','password_hash','SELECT') AS secrets`.execute(db)).rows;
 assert.deepEqual(context,{database:name,actor:'dota-preparation',can_bind:false,can_link:false,secrets:false});
 const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(db)).rows;
 assert.equal(owners.length,1);
 const owner=owners[0].id,stage=scope.tournamentId,team=scope.providerTeamId;
 const [receipt]=(await sql`SELECT w.id::text,fetched_at FROM preparation_authority.worker_rosters w
   WHERE stage=${stage} ORDER BY w.id DESC LIMIT 1`.execute(db)).rows;
 assert.ok(receipt,'missing_roster');
 const links=async()=> (await sql`SELECT count(*)::int AS n FROM provider_player_links`.execute(db)).rows[0].n;
 const before=await links();
 const run=()=>db.transaction().execute(tx=>prepareTeam(tx,owner,scope,receipt.id));
 if(expected==='confirmed'){
  const result=await checkConfirmation(db,owner,scope,receipt.id,run);
  assert.equal(await links(),before);
  return {receipt:receipt.id,fetchedAt:receipt.fetched_at,...result};
 }
 const first=await run();
 const result={receipt:receipt.id,fetchedAt:receipt.fetched_at,first};
 if(expected==='manual'){
  assert.deepEqual(first,{status:'review',changed:false,reasons:['shared_accounts_changed']});
  const pending=await sql`SELECT 1 FROM preparation_authority.history_demand
    WHERE stage=${stage} AND provider_team_id=${team}`.execute(db);
  assert.equal(pending.rows.length,0);
 }else if(expected==='missing'){
  assert.deepEqual(first,{status:'review',changed:false,reasons:['account_link_missing']});
 }else{
  assert.equal(expected,'verified');
  assert.deepEqual(first,{status:'review',changed:false,reasons:['roles_missing']});
  result.refresh=await refreshHistory(db,archive);
  assert.equal(result.refresh.fives,1);
  const [coverage]=(await sql`SELECT c.exact_maps,c.usable_maps,c.stable FROM preparation_authority.history_demand d
    JOIN preparation_authority.history_coverage c USING(accounts)
    WHERE stage=${stage} AND provider_team_id=${team}`.execute(db)).rows;
  assert.ok(coverage);
  result.coverage=coverage;
  result.second=await run();
  result.repeat=await run();
  assert.equal(result.repeat.changed,false);
  if(coverage.stable){
   assert.equal(result.second.status,'ready');
   assert.equal(result.repeat.status,'ready');
   const decision=await new PreparationAuthority(db,'restricted').current(owner,scope);
   assert.equal(decision?.origin,'automatic');
   result.roles=decision.selection.players.map(p=>({accountId:p.accountId,rolePos:p.rolePos}));
  }else{
   assert.deepEqual(result.second,first);
   assert.deepEqual(result.repeat,first);
  }
 }
 assert.equal(await links(),before);
 return result;
}

export async function runTrial(name,stage,team,expected){
 if(!/^prep_trial_[a-f0-9]{16}$/.test(name)||![stage,team].every(id=>/^[1-9]\d*$/.test(id))||
    !['manual','missing','verified','confirmed'].includes(expected))throw Error('invalid_scope');
 const open=database=>createDatabase('postgresql://dota-preparation@localhost/'+database+'?host=/var/run/postgresql');
 const db=open(name),archive=open('dota_descriptive_history');
 try{
  console.log(JSON.stringify(await rehearseStage(db,archive,name,{tournamentId:stage,providerTeamId:team},expected)));
 }finally{await db.destroy();await archive.destroy();}
}
