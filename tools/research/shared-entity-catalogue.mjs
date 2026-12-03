import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseEnv} from 'node:util';
import {CatalogIdSchema,IdentityTimeSchema,Steam32Schema} from '../../packages/contracts/dist/index.js';
import {catalogueFormat as format,catalogueReportPrefix,catalogueWriterLock,createDatabase,latestCatalogueEntry,readCatalogueBody,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';

const providers=new Set(['opendota','pandascore']);
const origins=new Set(['pc1','pc2']);
const evidenceDigest=value=>sha(Buffer.from(JSON.stringify(value)));
const iso=value=>value?.toISOString()??null;
const ordered=(a,b)=>a.localeCompare(b,'en');
const idOrder=(a,b)=>a.length-b.length || ordered(a,b);
const choice=(rows,key)=>[...Map.groupBy(rows,key)].sort(([a],[b])=>ordered(a,b));
const canonical=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);

export function combineEntityCatalogues(sources){
  assert(sources.length && new Set(sources.map(s=>s.origin)).size===sources.length,'duplicate catalogue origin');
  for(const s of sources){
    assert(origins.has(s.origin),'unknown catalogue origin');
    IdentityTimeSchema.parse(s.observedAt);
    if(s.capturedAt!==null)IdentityTimeSchema.parse(s.capturedAt);
  }
  const teams=choice(sources.flatMap(s=>s.teams.map(team=>({...team,origin:s.origin}))),
    t=>t.provider+':'+t.teamId).map(([,rows])=>{
    const {provider,teamId}=rows[0];
    return {provider,teamId,observations:rows.map(({provider:_provider,teamId:_id,...r})=>r).sort((a,b)=>ordered(a.origin,b.origin))};
  });
  const players=choice(sources.flatMap(s=>s.players.map(player=>({...player,origin:s.origin}))),r=>r.accountId)
    .map(([accountId,rows])=>({accountId,observations:rows.map(({accountId:_id,...r})=>r).sort((a,b)=>ordered(a.origin,b.origin))}))
    .sort((a,b)=>idOrder(a.accountId,b.accountId));
  const byOrigin=field=>sources.flatMap(s=>s[field].map(row=>({...row,origin:s.origin})))
    .sort((a,b)=>ordered(a.origin,b.origin) || ordered(a.recordedAt,b.recordedAt) || ordered(canonical(a),canonical(b)));
  return {format,sources:sources.map(({teams:_teams,players:_players,teamLinks:_teamsLinks,playerLinks:_playerLinks,...s})=>s)
    .sort((a,b)=>ordered(a.origin,b.origin)),teams,players,teamLinks:byOrigin('teamLinks'),playerLinks:byOrigin('playerLinks')};
}

function providerKey(provider,id){
  assert(providers.has(provider),'unknown team provider');
  return provider+':'+CatalogIdSchema.parse(id);
}

// Each device's local IDs are used only to join its own records, then removed.
async function collect(uri,origin,archive=null){
  const url=new URL(uri);
  assert(['localhost','127.0.0.1','::1','[::1]'].includes(url.hostname),'catalogue source database must be local');
  const db=createDatabase(uri);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[state]}=await sql`SELECT transaction_timestamp() AS "observedAt",revision::text AS "identityRevision",
        to_regclass('tournament_history_organizations') IS NOT NULL AS "globalLinks",
        to_regclass('stage_history_organizations') IS NOT NULL AS "stageLinks",
        to_regclass('player_comparison_accounts') IS NOT NULL AS "comparisonLinks"
        FROM identity_registry_state WHERE singleton`.execute(tx);
      const {rows:teams}=await sql`SELECT 'opendota' AS provider,t.opendota_team_id::text AS "teamId",
          t.name,t.tag,t.synced_at AS "fetchedAt",t.updated_at AS "recordedAt",NULL::text AS "sourceSha256"
        FROM teams t WHERE t.opendota_team_id>0
        UNION ALL
        SELECT 'pandascore',c.external_team_id::text,t.name,t.tag,NULL::timestamptz,c.recorded_at,
          CASE WHEN c.source->>'payloadSha256' ~ '^[a-f0-9]{64}$' THEN c.source->>'payloadSha256' END
        FROM provider_team_catalogue c JOIN teams t ON t.id=c.team_id WHERE c.provider='pandascore'`.execute(tx);
      const {rows:players}=await sql`SELECT id::text,opendota_account_id::text AS "accountId", nickname,
          steam64_id AS "steam64",synced_at AS "fetchedAt",updated_at AS "recordedAt",
          ARRAY(SELECT DISTINCT alias FROM player_alias_history a WHERE a.player_id=p.id ORDER BY alias) AS aliases
        FROM players p WHERE opendota_account_id>0 ORDER BY opendota_account_id`.execute(tx);
      const accountGroups=Map.groupBy(await readAccountEvidence(tx,players.map(p=>p.accountId)),e=>e.externalAccountId);
      const {rows:activeGlobal}=state.globalLinks?await sql`SELECT panda_team_id::text AS "pandaTeamId",
          opendota_team_id::text AS "openDotaTeamId",NULL::text AS "scopeTournamentId",
          tournament_id::text AS "sourceTournamentId",match_ids::text[] AS "mapIds",roster_sha256 AS "sourceSha256",
          confirmed_at AS "recordedAt" FROM tournament_history_organizations WHERE revoked_at IS NULL`.execute(tx):{rows:[]};
      const {rows:activeStage}=state.stageLinks?await sql`SELECT panda_team_id::text AS "pandaTeamId",
          opendota_team_id::text AS "openDotaTeamId",tournament_id::text AS "scopeTournamentId",
          tournament_id::text AS "sourceTournamentId",match_ids::text[] AS "mapIds",evidence_sha256 AS "sourceSha256",
          confirmed_at AS "recordedAt" FROM stage_history_organizations WHERE revoked_at IS NULL`.execute(tx):{rows:[]};
      const {rows:comparisons}=state.comparisonLinks?await sql`SELECT p.opendota_account_id::text AS "primarySteam32",
          a.opendota_account_id::text AS "additionalSteam32",c.source_url,c.confirmed_at AS "recordedAt"
        FROM player_comparison_accounts c JOIN players p ON p.id=c.primary_id JOIN players a ON a.id=c.additional_id
        WHERE c.revoked_at IS NULL AND p.opendota_account_id>0 AND a.opendota_account_id>0`.execute(tx):{rows:[]};
      return {origin,observedAt:iso(state.observedAt),capturedAt:archive?.capturedAt??null,
        archiveInventorySha256:archive?.digest??null,identityRevision:state.identityRevision,
        teams:teams.map(({provider,teamId,name,tag,fetchedAt,recordedAt,sourceSha256})=>({
          provider,teamId,name,tag,fetchedAt:iso(fetchedAt),recordedAt:iso(recordedAt),sourceSha256
        })),
        players:players.map(({id,accountId,nickname,steam64,fetchedAt,recordedAt,aliases})=>{
          const claims=accountGroups.get(accountId)??[];
          const identity=resolveIdentity(claims,accountId,null);
          const identityStatus=identity.playerId && identity.playerId!==id?'conflict':identity.status;
          const evidence=claims.map(({provider,status,eventAt,knownAt,fetchedAt,source,evidenceRef,playerId})=>({
            provider,status,eventAt,knownAt,fetchedAt,target:playerId===id?'this_account':'other_local_record',
            referenceSha256:evidenceDigest([source,evidenceRef])
          })).sort((a,b)=>ordered(a.fetchedAt,b.fetchedAt)||ordered(a.referenceSha256,b.referenceSha256)||ordered(canonical(a),canonical(b)));
          // A malformed or contradictory Steam64 value cannot become cross-PC evidence.
          const steamId=steam64===String(76561197960265728n+BigInt(accountId))?steam64:null;
          return {accountId,nickname,aliases,steam64:steamId,identityStatus,evidence,
            fetchedAt:iso(fetchedAt),recordedAt:iso(recordedAt)};
        }),
        teamLinks:[...activeGlobal,...activeStage].map(r=>({...r,recordedAt:iso(r.recordedAt),mapIds:r.mapIds.sort(idOrder)})),
        playerLinks:comparisons.map(({primarySteam32,additionalSteam32,source_url,recordedAt})=>({
          primarySteam32,additionalSteam32,referenceSha256:evidenceDigest(source_url),recordedAt:iso(recordedAt)
        }))};
    });
  }finally{await db.destroy();}
}

export function inspectEntityCatalogue(catalogue){
  assert.equal(catalogue.format,format,'unexpected catalogue format');
  const keys=new Set(catalogue.sources.map(r=>r.origin));
  assert.equal(keys.size,catalogue.sources.length,'duplicate catalogue origin');
  for(const origin of keys)assert(origins.has(origin),'unknown origin');
  const teams=new Set(),players=new Set();
  for(const t of catalogue.teams){
    const key=providerKey(t.provider,t.teamId);
    assert(!teams.has(key),'duplicate team');
    teams.add(key);
    assert(t.observations.length && t.observations.every(o=>keys.has(o.origin)),'invalid team source');
  }
  for(const p of catalogue.players){
    assert(!players.has(Steam32Schema.parse(p.accountId)),'duplicate Steam32');
    players.add(p.accountId);
    assert(p.observations.length && p.observations.every(o=>keys.has(o.origin)),'invalid player source');
  }
  for(const l of catalogue.teamLinks){
    assert(keys.has(l.origin) && teams.has(providerKey('opendota',l.openDotaTeamId)) && teams.has(providerKey('pandascore',l.pandaTeamId)),'unmapped team link');
  }
  for(const l of catalogue.playerLinks){
    assert(keys.has(l.origin) && players.has(l.primarySteam32) && players.has(l.additionalSteam32),'unmapped player link');
  }
  return {teams:teams.size,openDotaTeams:catalogue.teams.filter(t=>t.provider==='opendota').length,
    pandaScoreTeams:catalogue.teams.filter(t=>t.provider==='pandascore').length,players:players.size,
    verifiedPlayers:catalogue.players.filter(p=>p.observations.some(o=>o.identityStatus==='verified')&&
      p.observations.every(o=>o.identityStatus!=='conflict')).length,
    teamLinks:catalogue.teamLinks.length,playerLinks:catalogue.playerLinks.length,
    observations:catalogue.sources.map(s=>({origin:s.origin,
      teams:catalogue.teams.filter(t=>t.observations.some(o=>o.origin===s.origin)).length,
      players:catalogue.players.filter(p=>p.observations.some(o=>o.origin===s.origin)).length}))};
}

function extractSource(report,source){
  const rows=(entries,keys)=>entries.flatMap(entry=>entry.observations.filter(o=>o.origin===source.origin)
    .map(({origin,...data})=>({...Object.fromEntries(keys.map(k=>[k,entry[k]])),...data})));
  const links=entries=>entries.filter(l=>l.origin===source.origin).map(({origin,...l})=>l);
  return {...source,teams:rows(report.teams,['provider','teamId']),players:rows(report.players,['accountId']),
    playerLinks:links(report.playerLinks),teamLinks:links(report.teamLinks)};
}

function sourceDigest(source){
  const {sources,...facts}=combineEntityCatalogues([source]);
  // The collection clock changes on every run. Only facts, evidence or a change from archive to live need publishing.
  return sha(Buffer.from(canonical({...facts,capturedAt:source.capturedAt,archiveInventorySha256:source.archiveInventorySha256})));
}

/** Both PCs serialize read/merge/publish; acquire the lock before taking the local snapshot. */
export async function publishEntityCatalogue(db,origin,readSource){
  assert(origins.has(origin),'invalid_catalogue_origin');
  return db.transaction().setIsolationLevel('read committed').execute(async tx=>{
    await sql`SET LOCAL lock_timeout='20s'`.execute(tx);
    await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
    await sql`SELECT pg_advisory_xact_lock(${catalogueWriterLock}::bigint)`.execute(tx);
    const head=await latestCatalogueEntry(tx),source=await readSource();
    assert.equal(source.origin,origin);
    const local=combineEntityCatalogues([source]);
    inspectEntityCatalogue(local);
    const fingerprint=sourceDigest(source);
    if(head?.originDigests?.[origin]===fingerprint)return {status:'unchanged',origin,sha256:head.sha256};
    let others=[];
    if(head){
      const prior=await readCatalogueBody(tx,head.sha256);
      inspectEntityCatalogue(prior);
      const old=prior.sources.find(s=>s.origin===origin);
      if(old){
        assert(BigInt(source.identityRevision)>=BigInt(old.identityRevision)&&
          source.observedAt>=(old.capturedAt??old.observedAt),'older_local_catalogue');
      }
      others=prior.sources.filter(s=>s.origin!==origin).map(s=>extractSource(prior,s));
    }
    const sources=[...others,source],merged=combineEntityCatalogues(sources);
    const summary=inspectEntityCatalogue(merged);
    const body=Buffer.from(JSON.stringify(merged,null,2)+'\n'),sha256=sha(body);
    const name=catalogueReportPrefix+sha256+'.json';
    const originDigests=Object.fromEntries(sources.map(s=>[s.origin,s.origin===origin?fingerprint:sourceDigest(s)]));
    const entry=Buffer.from(JSON.stringify({format:'shared-research-report-v1',name,reportFormat:format,sha256,originDigests,
      previousIndexSha256:head?.indexSha256??null}));
    for(const bytes of [body,entry]){
      await sql`INSERT INTO public.research_artifacts(sha256,body) VALUES(${sha(bytes)},${bytes})
        ON CONFLICT(sha256) DO NOTHING`.execute(tx);
    }
    return {status:'published',origin,name,sha256,teams:summary.teams,players:summary.players};
  });
}

async function main(mode,path,...args){
  if(mode==='sync'){
    assert(origins.has(path)&&!args.length,'expected sync pc1|pc2');
    const uri=new URL(process.env.RESEARCH_DATABASE_URL);
    if(process.env.CATALOGUE_TUNNEL_PORT){
      assert(uri.hostname==='127.0.0.1'&&process.env.CATALOGUE_TUNNEL_PORT==='55435','invalid_catalogue_tunnel');
      uri.port=process.env.CATALOGUE_TUNNEL_PORT;
    }
    const db=createDatabase(uri.href);
    try{console.log(JSON.stringify(await publishEntityCatalogue(db,path,()=>collect(process.env.DATABASE_URL,path))));}
    finally{await db.destroy();}
    return;
  }
  assert(path,'expected collect|inspect FILE');
  if(mode==='collect'){
    assert(args.length===0||args.length===2,'expected [PC2_ENV PC2_INVENTORY]');
    const sources=[collect(process.env.DATABASE_URL,'pc1')];
    if(args.length){
      const bytes=await readFile(args[1]);
      const archive={capturedAt:IdentityTimeSchema.parse(JSON.parse(bytes).capturedAt),digest:sha(bytes)};
      const pc2=parseEnv(await readFile(args[0],'utf8')).DATABASE_URL;
      sources.push(collect(pc2,'pc2',archive));
    }
    const catalogue=combineEntityCatalogues(await Promise.all(sources)),summary=inspectEntityCatalogue(catalogue);
    const bytes=Buffer.from(JSON.stringify(catalogue,null,2)+'\n');
    await writeFile(path,bytes,{flag:'wx'});
    console.log(JSON.stringify({sha256:sha(bytes),bytes:bytes.length,...summary}));
    return;
  }
  assert(mode==='inspect','expected collect|inspect FILE');
  const bytes=await readFile(path),catalogue=JSON.parse(bytes);
  const summary=inspectEntityCatalogue(catalogue);
  if(!args.length)console.log(JSON.stringify({sha256:sha(bytes),...summary}));
  else if(args[0]==='team' && args.length===3){
    const key=providerKey(args[1],args[2]);
    console.log(JSON.stringify(catalogue.teams.find(t=>t.provider+':'+t.teamId===key)??null));
  }else if(args[0]==='player' && args.length===2){
    const id=Steam32Schema.parse(args[1]);
    console.log(JSON.stringify(catalogue.players.find(p=>p.accountId===id)??null));
  }else throw Error('expected team PROVIDER TEAM_ID | player STEAM32');
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{await main(...process.argv.slice(2));}catch(error){
    if(process.argv[2]!=='sync')throw error;
    console.error(JSON.stringify({status:'failed',code:error.message==='older_local_catalogue'?'older_local_catalogue':'catalogue_sync_failed'}));
    process.exitCode=1;
  }
}
