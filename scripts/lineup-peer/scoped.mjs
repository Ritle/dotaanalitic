import {randomUUID} from 'node:crypto';
import {sql,RosterCatalogueRepository} from '../../packages/db/dist/index.js';
import {LineupTemplateRepository} from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import {requireMatch} from './exchange.mjs';
import {decide,stamp,fingerprint,pairs} from './decisions.mjs';
import {publishScoped,readScopedSigned,readScoped} from './scoped-data.mjs';
const keyOf=r=>r.tournamentId+':'+r.providerTeamId;
async function owner(db){const rows=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(db)).rows;requireMatch(rows.length===1,'owner');return rows[0].id;}
async function linksFor(db,actor){
 return (await sql`SELECT c.id,p.opendota_account_id::text AS a,q.opendota_account_id::text AS b FROM player_comparison_accounts c JOIN players p ON p.id=c.primary_id JOIN players q ON q.id=c.additional_id
  WHERE c.owner_id=${actor}::uuid AND c.revoked_at IS NULL AND c.confirmed_at<clock_timestamp()`.execute(db)).rows;
}
// Only roles are imported. Local bindings and selected accounts remain authoritative.
export async function targetFor(db,row){
 const actor=await owner(db),repo=new RosterCatalogueRepository(db);
 const binding=await repo.latest(actor,row.providerTeamId,row.tournamentId)??await repo.latest(actor,row.providerTeamId);
 if(!binding?.usable)return {status:'waiting_accounts'};
 const links=await linksFor(db,actor),used=[];
 const selected=row.players.map(p=>{
  const q=binding.players.find(x=>x.providerPlayerId===p.providerPlayerId);
  if(!q||q.identityStatus!=='verified')return null;
  if(q.accountId!==p.accountId){
   const link=links.find(l=>[l.a,l.b].sort().join('/')===[q.accountId,p.accountId].sort().join('/'));
   if(!link||binding.players.some(x=>x.accountId===p.accountId))return null;used.push(link.id);
  }
  return q;
 });
 if(selected.some(p=>!p)||new Set(selected.map(p=>p.playerId)).size!==5)return {status:'binding_mismatch'};
 const scope={tournamentId:row.tournamentId,providerTeamId:row.providerTeamId,bindingRevision:binding.revision};
 const current=await new LineupTemplateRepository(db).current(binding.teamId,scope);
 const players=binding.players.map(({providerPlayerId,accountId})=>({providerPlayerId,accountId}));
 const local={id:row.providerTeamId,binding:binding.revision,boundAt:binding.recordedAt,revision:current?.revision??0,confirmedAt:current?.confirmedAt??null,players,
  roles:current?.lineup.toSorted((a,b)=>a.rolePos-b.rolePos).map(p=>binding.players.find(b=>b.playerId===p.playerId)?.accountId)??null};
 const peer={id:row.providerTeamId,binding:row.bindingRevision,boundAt:row.boundAt,revision:row.roleRevision,confirmedAt:row.rolesConfirmedAt,players,roles:selected.map(p=>p.accountId)};
 return {status:'ready',actor,binding,scope,current,local,peer,links:used,lineup:selected.map((p,i)=>({playerId:p.playerId,rolePos:i+1}))};
}
export async function receiveScoped(db,expected,row){
 requireMatch(expected.status==='ready','scoped_not_ready');
 const write=()=>db.transaction().setIsolationLevel('serializable').execute(async tx=>{
  await sql`SET LOCAL lock_timeout='5s'`.execute(tx);await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
  const actor=(await sql`SELECT id FROM app_users WHERE id=${expected.actor}::uuid AND is_active AND account_role='owner' FOR SHARE`.execute(tx)).rows;
  requireMatch(actor.length===1,'owner_changed');
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-team:'+expected.binding.teamId},0))`.execute(tx);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'catalogue-binding:'+expected.actor+':'+row.providerTeamId},0))`.execute(tx);
  for(const p of [...row.players].sort((a,b)=>a.providerPlayerId.localeCompare(b.providerPlayerId)))await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'player-link:'+expected.actor+':'+p.providerPlayerId},0))`.execute(tx);
  if(expected.links.length)await sql`SELECT id FROM player_comparison_accounts WHERE id=ANY(${expected.links}::bigint[]) FOR SHARE`.execute(tx);
  const fresh=await targetFor(tx,row);
  requireMatch(fresh.status==='ready'&&fresh.binding.teamId===expected.binding.teamId&&fresh.binding.revision===expected.binding.revision&&fresh.binding.recordedAt===expected.binding.recordedAt&&pairs(fresh.local.players)===pairs(expected.local.players),'binding_changed');
  requireMatch(JSON.stringify(stamp(fresh.local))===JSON.stringify(stamp(expected.local)),'role_changed');
  requireMatch(JSON.stringify(fresh.lineup)===JSON.stringify(expected.lineup),'link_changed');
  const result=await new LineupTemplateRepository(tx).save(expected.actor,expected.binding.teamId,{requestId:randomUUID(),confirmedByOwner:true,expectedRevision:expected.local.revision,scope:fresh.scope,lineup:fresh.lineup});
  requireMatch(JSON.stringify(result.scope)===JSON.stringify(fresh.scope)&&JSON.stringify(result.lineup)===JSON.stringify(fresh.lineup),'scoped_readback');return result;
 });
 for(let attempt=0;;attempt++)try{return await write();}catch(e){if(attempt>=2||!(e.code==='40001'||e.code==='23505'&&e.constraint==='owner_lineup_templates_team_id_revision_key'))throw e;}
}
export async function exchangeScoped({local,remote,origin,peer,key,publicKey,apply,base={}}){
 requireMatch(origin!==peer&&publicKey,'scoped_untrusted_peer');
 const own=await publishScoped(local,remote,origin,key,apply);
 const foreign=await remote.transaction().setIsolationLevel('repeatable read').execute(async tx=>{await sql`SET TRANSACTION READ ONLY`.execute(tx);return readScopedSigned(tx,peer,publicKey);});
 if(!foreign)return {status:'peer_pending',items:[],local:own?.main??null,source:null};
 const result={status:'checked',local:own?.main??null,source:foreign.main,items:[]};
 const ids=new Set([...(own?.rows??[]),...foreign.rows].map(keyOf));
 for(const id of ids){
  const row=foreign.rows.find(r=>keyOf(r)===id),entry={key:id,status:'waiting'};result.items.push(entry);if(!row)continue;
  const target=await targetFor(local,row);if(target.status!=='ready'){entry.status=target.status;continue;}
  const state=base[id];
  // Fingerprints alone cannot validate a new local binding or a changed account projection.
  if(state&&(state.local.binding!==target.local.binding||state.local.boundAt!==target.local.boundAt)){entry.status='review';continue;}
  entry.status=decide(target.local,target.peer,state);
  if(entry.status==='import'&&apply){
   const latest=await remote.transaction().setIsolationLevel('repeatable read').execute(async tx=>{await sql`SET TRANSACTION READ ONLY`.execute(tx);return readScoped(tx,peer);});
   requireMatch(latest?.main===foreign.main&&latest.extra===foreign.extra,'scoped_peer_changed');
   try{await receiveScoped(local,target,row);entry.status='applied';}
   catch(e){entry.status='review';entry.reason=['binding_changed','role_changed','link_changed','owner_changed'].includes(e.message)?e.message:'scoped_apply_failed';}
  }
  if(['same','linked','applied'].includes(entry.status)){
   const after=entry.status==='applied'?await targetFor(local,row):target;
   requireMatch(after.status==='ready'&&fingerprint(after.local)===fingerprint(after.peer),'scoped_readback');
   base[id]={local:stamp(after.local),peer:stamp(after.peer)};
  }
 }
 if(apply&&result.items.some(i=>i.status==='applied'))result.local=(await publishScoped(local,remote,origin,key,true))?.main??null;
 return result;
}
