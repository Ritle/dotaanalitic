import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase,sql,PlayerHistoryRepository} from '../../packages/db/dist/index.js';
import {receiptMap} from './backfill-shared-player-history.mjs';
const [output,...extra]=process.argv.slice(2);
assert(output&&!extra.length,'Expected new report path');
const url=new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/dota_analytics','application_database_required');
const isolatedUrl=new URL(url);isolatedUrl.pathname='/dota_dl30_descriptive_isolated';
const app=createDatabase(url.href),isolated=createDatabase(isolatedUrl.href);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function snapshot(db,withSources){
 return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
  const maps=(await sql`SELECT m.id::text,m.started_at,m.is_pro,m.ingest_state,m.patch_id,
   (SELECT opendota_team_id::text FROM teams WHERE id=m.radiant_team_id) radiant_native,
   (SELECT opendota_team_id::text FROM teams WHERE id=m.dire_team_id) dire_native,
   (SELECT count(*)::int FROM match_players p WHERE p.match_id=m.id) slots,
   (SELECT count(DISTINCT source_account_id)::int FROM match_players p WHERE p.match_id=m.id) accounts,
   (SELECT patch_label FROM reviewed_map_patch p WHERE p.match_id=m.id) reviewed_patch
   FROM matches m JOIN leagues l ON l.id=m.league_id WHERE l.opendota_league_id=20635 ORDER BY m.id`.execute(tx)).rows;
  if(!withSources)return {maps};
  const receipts=(await sql`SELECT m.id::text AS id,m.started_at AS started,m.duration_seconds AS duration,m.radiant_win AS winner,
   l.opendota_league_id::text AS league,r.fetched_at AS fetched,r.payload_sha256 AS original,r.source_payload AS payload,
   (SELECT jsonb_agg(jsonb_build_array(p.player_slot,p.source_account_id::text,p.hero_id) ORDER BY p.player_slot)
    FROM match_players p WHERE p.match_id=m.id) AS slots
   FROM matches m JOIN leagues l ON l.id=m.league_id
   JOIN LATERAL (SELECT * FROM provider_ingest_receipts r WHERE r.canonical_match_id=m.id
    AND r.provider_match_id=m.id::text AND r.provider='opendota' AND r.adapter_version='opendota-provider-v2'
    AND r.status='accepted' AND r.known_at IS NULL ORDER BY r.fetched_at DESC,r.id DESC LIMIT 1) r ON true
   WHERE l.opendota_league_id=20635 AND m.is_pro IS TRUE AND m.ingest_state='accepted' ORDER BY m.id`.execute(tx)).rows;
  const checks=receipts.map(row=>{
   try{const map=receiptMap(row);return {id:row.id,status:'verified',fetchedAt:map.fetchedAt,originalSha256:map.originalSha256,
     projectionSha256:digest(map.projection),accounts:map.projection.players.map(p=>String(p.account_id)).sort()};}
   catch{return {id:row.id,status:'invalid_projection'};}
  });
  return {maps,checks};
 });
}
try{
 const local=await snapshot(app,false),archive=await snapshot(isolated,true);
 const players=await app.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  return (await sql`SELECT t.team_id::text,t.revision,t.lineup FROM owner_lineup_templates t
    WHERE t.team_id=6545 ORDER BY t.revision DESC LIMIT 1`.execute(tx)).rows;
 });
 const lineup=players[0]?.lineup??[];
 const accounts=await app.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  return (await new PlayerHistoryRepository(tx).bindings(lineup.map(p=>p.playerId)))??[];
 });
 const workingIds=new Set(local.maps.map(m=>m.id));
 const verified=archive.checks.filter(r=>r.status==='verified');
 const allMaps=new Map([...local.maps,...archive.maps].map(m=>[m.id,m]));
 const teamIds=[...new Set([...allMaps.values()].flatMap(m=>[m.radiant_native,m.dire_native]).filter(Boolean))].sort();
 const report={format:'dl30-operational-gap-audit-v1',checkedAt:new Date().toISOString(),leagueId:'20635',
   workingMaps:local.maps.length,isolatedMaps:archive.maps.length,verifiedProjections:verified.length,
   missingInWorking:verified.filter(r=>!workingIds.has(r.id)).map(r=>r.id),
   teams:teamIds.map(teamId=>({teamId,knownMaps:[...allMaps.values()].filter(m=>[m.radiant_native,m.dire_native].includes(teamId)).map(m=>({id:m.id,working:workingIds.has(m.id)}))})),
   maps:archive.maps.map(m=>({...m,working:workingIds.has(m.id),receipt:archive.checks.find(r=>r.id===m.id)??null})),
   innerCircle:{teamId:'6545',revision:players[0]?.revision??null,players:lineup.map(p=>({
    playerId:p.playerId,matchingVerifiedAccountMaps:verified.filter(m=>accounts.some(a=>a.playerId===p.playerId&&m.accounts.includes(a.accountId))).map(m=>m.id)
   }))},boundaries:{readOnly:true,providerRequests:0,workingImports:0,trainingExports:0},
   limitation:'Account matches are candidate coverage, not a new identity adjudication. Isolated projections remain outside working matches and model exports.'};
 await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({workingMaps:report.workingMaps,isolatedMaps:report.isolatedMaps,verifiedProjections:report.verifiedProjections,teams:report.teams.length,
 unreviewedPatches:archive.maps.filter(m=>m.patch_id===null&&m.reviewed_patch===null).length,
 missingInWorking:report.missingInWorking.length,innerCircle:report.innerCircle.players.map(p=>({playerId:p.playerId,maps:p.matchingVerifiedAccountMaps.length})),
 target:report.maps.find(m=>m.id==='9114529527'),reportSha256:createHash('sha256').update(JSON.stringify(report,null,2)+'\n').digest('hex')}));
}finally{await isolated.destroy();await app.destroy();}
