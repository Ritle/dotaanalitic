import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {sql,RosterCatalogueRepository,PreparationAuthority} from '../../../packages/db/dist/index.js';
import {LineupTemplateRepository} from '../../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import {syncRosterEvidence,collectRosterEvidence} from '../../../apps/api/dist/modules/lineup-sync/evidence.js';
import {syncTable} from '../../research/sync-operational-copy.mjs';
import {prepareTeam} from './cycle.mjs';
import {stageCheckKey} from '../../../apps/api/dist/modules/upcoming/stage-check.js';
import {GeneralLineups} from '../../../apps/api/dist/modules/lineup-sync/general.js';
import {RostersCacheDataSchema} from '../../../packages/contracts/dist/index.js';


const sha=b=>createHash('sha256').update(b).digest('hex');
const tables=['teams','provider_team_catalogue','expected_roster_catalogue_bindings','provider_player_links','owner_lineup_templates'];
const trial=/^prep_trial_[a-f0-9]{16}$/;

// Connection setup belongs to the operator. Check *every* session before the first write.
async function verifyCopies({source,destination,sender,reader,worker,from,to}){
 const context='SELECT current_database() AS name,current_user AS actor';
 const check=async db=>(await sql.raw(context).execute(db)).rows[0];
 const a=await check(source),b=await check(destination);
 assert(trial.test(a.name)&&trial.test(b.name)&&a.name!==b.name,'wrong_trial');
 assert(a.actor==='dota_operations_loader'&&b.actor===a.actor,'wrong_loader');
 assert.deepEqual(await check(sender),{name:b.name,actor:'dota_registry_pc1'});
 assert.deepEqual(await check(reader),{name:b.name,actor:'dota_registry_pc2'});
 assert.deepEqual(await check(worker),{name:b.name,actor:'dota-preparation'});
 assert.deepEqual((await from.query(context)).rows,[a]);
 assert.deepEqual((await to.query(context)).rows,[{name:b.name,actor:'dota_operations_sync'}]);
}

async function transfer(from,to,repeat){
 await from.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  await to.query('BEGIN');
  const counts=[];
  for(const name of tables){
   const {inserted,updated}=await syncTable(from,to,name);
   assert.equal(updated,0);counts.push(inserted);
  }
  assert.deepEqual(counts,repeat?[0,0,0,0,0]:[1,1,1,5,1]);
  await to.query('COMMIT');
  return counts;
 }catch(error){
  await to.query('ROLLBACK');throw error;
 }finally{await from.query('ROLLBACK')}
}

async function confirm(source,owner,scope,snap,current,list){
 const {providerTeamId:team,tournamentId:stage}=scope;
 return source.transaction().execute(async tx=>{
  const repo=new RosterCatalogueRepository(tx),at=new Date().toISOString();
  const {fetchedAt,payloadSha256}=snap.source;
  const org=await repo.pandaTeam(team,current.name,{fetchedAt,payloadSha256});
  const slots=list.map(({providerPlayerId,accountId,playerId})=>({providerPlayerId,accountId,localPlayerId:playerId}));
  const request={requestId:randomUUID(),providerTeamId:team,teamId:team,teamProvider:'pandascore',expectedRevision:0,players:slots,rosterSha256:payloadSha256,registrySha256:null,confirmedByOwner:true};
  const binding=await repo.save(owner,request,{providerTeamId:team,teamId:org.id,teamName:org.name,revision:1,recordedAt:at,usable:true,
   players:list.map(({role,...p})=>({...p,proMaps:0,identityStatus:'verified'})),
   source:{provider:'local',tournamentId:stage,fetchedAt:at,payloadSha256:sha(JSON.stringify(slots)),rosterFetchedAt:fetchedAt,rosterSha256:payloadSha256,
   team:{provider:'pandascore',externalTeamId:team,fetchedAt,payloadSha256}}});
  assert.equal(binding.usable,true);
  const template=await new LineupTemplateRepository(tx).save(owner,org.id,{scope:{...scope,bindingRevision:binding.revision},requestId:request.requestId,confirmedByOwner:true,
    expectedRevision:0,lineup:list.map(p=>({playerId:p.playerId,rolePos:p.role}))});
  return {teamId:org.id,key:stageCheckKey(scope,request.requestId,org.id,binding.revision,template.revision)};
 });
}

export function assertStageResult(results,scope,key,expected){
 const rows=results.filter(r=>r.tournamentId===scope.tournamentId&&r.providerTeamId===scope.providerTeamId);
 assert.equal(rows.length,1);
 const [row]=rows;
 assert(!row.failure&&!row.changed&&row.checked);
 assert.equal(row.stageCheck,key);
 assert.equal(row.status,expected.status);
 assert.deepEqual(row.reasons,expected.reasons);
}

// Copies only. Both begin with the same catalogue. The source additionally holds
// one or two reviewed primary accounts with their own local receipts.
export async function rehearseStageSync(connections,{stage,team,manual,primary,otherStage,synthetic}){
 await verifyCopies(connections);
 const {source,destination,sender,reader,worker,from,to}=connections;
 assert([stage,team,otherStage].every(id=>typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id))&&stage!==otherStage);
 assert([1,2].includes(primary.length)&&new Set(primary).size===primary.length&&primary.every(k=>/^[a-f0-9]{64}$/.test(k)));
 assert.equal(manual.length,5);
 assert(manual.every((p,i)=>p.role===i+1&&[p.accountId,p.providerPlayerId].every(v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v))));
 const scope={tournamentId:stage,providerTeamId:team};
 const owners=(await sql`SELECT id FROM app_users WHERE account_role='owner' AND is_active`.execute(source)).rows;
 assert.equal(owners.length,1);
 const owner=owners[0].id;
 const [roster]=(await sql`SELECT id::text,body,digest,fetched_at FROM preparation_authority.worker_rosters AS r WHERE stage=${stage} ORDER BY r.id DESC LIMIT 1`.execute(source)).rows;
 assert(sha(roster.body)===roster.digest);
 const snap=RostersCacheDataSchema.parse(JSON.parse(roster.body)),current=snap.data.find(t=>t.providerTeamId===team);
 assert.equal(current.players.length,5);assert.equal(snap.source.fetchedAt,roster.fetched_at.toISOString());
 assert.equal(snap.source.endpoint,'/tournaments/'+stage+'/rosters');
 assert.equal(snap.source.adapterVersion==='synthetic-v1',synthetic);
 const age=Date.now()-Date.parse(snap.source.fetchedAt);
 assert(age>=0&&age<280000,'unexpected_receipt_age_ms='+age+' id='+roster.id);
 const [target]=(await sql`SELECT id::text,digest FROM preparation_authority.worker_rosters AS r WHERE stage=${stage} ORDER BY r.id DESC LIMIT 1`.execute(destination)).rows;
 assert.deepEqual(target,{id:roster.id,digest:roster.digest});
 const original=await collectRosterEvidence(source);
 assert(!original.some(e=>primary.includes(e.digest)));
 const push=()=>syncRosterEvidence(source,sender);
 const before=await push();
 assert.equal(before.delivered,0);
 const all=(await sql`SELECT id::text,opendota_account_id::text AS account FROM players WHERE opendota_account_id=ANY(${manual.map(p=>p.accountId)}::bigint[])`.execute(source)).rows;
 assert.equal(all.length,5);
 const list=manual.map(p=>({...p,playerId:all.find(r=>r.account===p.accountId).id,name:current.players.find(m=>m.providerPlayerId===p.providerPlayerId).name}));
 const {teamId,key}=await confirm(source,owner,scope,snap,current,list);
 const checks=[];
 async function verifyResult(expected){
  for(const db of [sender,reader]){
   const results=await new GeneralLineups(fn=>fn(db)).pendingTeams();
   assertStageResult(results,scope,key,expected);
  }
  checks.push(expected.status);
 }
 const selected=await collectRosterEvidence(source);
 const previous=new Set(original.map(p=>p.digest));
 const added=selected.filter(p=>!previous.has(p.digest));
 assert.deepEqual(added.map(p=>p.digest).sort(),[...primary].sort());
 await assert.rejects(push(),/roster_numeric_mapping_pending/);
 const copied=await transfer(from,to,false);
 const run=()=>worker.transaction().execute(tx=>prepareTeam(tx,owner,scope,roster.id));
 const missing=await run();
 assert.deepEqual(missing,{status:'review',changed:false,reasons:['identity_unverified']});
 await verifyResult(missing);
 const sent=await push();
 assert.equal(sent.delivered,primary.length);
 const first=await run();
 assert.deepEqual(first,{status:'ready',changed:true,reasons:[]});
 await verifyResult(first);
 const copiedAgain=await transfer(from,to,true);
 const replay=await push();
 assert.equal(replay.delivered,0);
 const repeat=await run();
 assert.deepEqual(repeat,{status:'ready',changed:false,reasons:[]});
 await verifyResult(repeat);
 const state=await verifyStage(destination,owner,teamId,scope,manual,primary,otherStage);
 return {receipt:roster.id,fetchedAt:snap.source.fetchedAt,synthetic,before,copied,missing,sent,first,copiedAgain,replay,repeat,state,checks};
}

async function verifyStage(tx,owner,teamId,scope,manual,primary,otherStage){
 const {providerTeamId:team,tournamentId:stage}=scope;
 const roles=new LineupTemplateRepository(tx);
 const approved=await roles.current(teamId,{...scope,bindingRevision:1});
 assert(approved);assert.equal(await roles.current(teamId),null);
 assert.equal(await roles.current(teamId,{...scope,tournamentId:otherStage,bindingRevision:1}),null);
 const authority=new PreparationAuthority(tx),decision=await authority.current(owner,scope);
 assert.equal(decision.revision,1);assert.equal(decision.origin,'automatic');
 assert.deepEqual(decision.selection.players.map(p=>({accountId:p.accountId,providerPlayerId:p.providerPlayerId,role:p.rolePos})).sort((a,b)=>a.role-b.role),manual);
 const [state]=(await sql`SELECT
   (SELECT count(*)::int FROM preparation_authority.decisions WHERE provider_team_id=${team}) AS decisions,
   (SELECT count(*)::int FROM preparation_authority.general_lineups WHERE provider_team_id=${team}) AS general,
   (SELECT count(*)::int FROM player_account_evidence p JOIN account_evidence_local_receipts r ON r.evidence_id=p.id
    WHERE p.evidence_sha256=ANY(${primary}::text[]) AND r.database_key=account_evidence_database_key()) AS receipts,
   (SELECT evidence_text::jsonb#>>'{proofs,roles,scope,tournamentId}' FROM preparation_authority.validation_receipts
     WHERE input#>>'{scope,providerTeamId}'=${team}) AS stage`.execute(tx)).rows;
 assert.deepEqual(state,{decisions:1,general:0,receipts:primary.length,stage});
 return state;
}
