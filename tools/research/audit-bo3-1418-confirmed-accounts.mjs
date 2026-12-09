import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {groupBo3History} from './bo3-account-groups.mjs';
import {pinned,sha} from './research-inputs.mjs';

const root=new URL('../../',import.meta.url), dir=new URL('.tools/epl-monitor-preparation/',root);
const historySha='90dc15da34a95ed57618ceedc598d942243a94f7f02f3f96df7e3da73eff2046';
const oldManifestSha='83d7adfb970b5021c9b711f77bf70bd82ab195cc8f566c9cd34251991915788f';
const r2HistorySha='bafee7d5ad05a0d2a0d1a1eefd98820abd101f350627cadd0210deb8253fcdc1';
const dbNames=['dota_analytics_current','pc2_epl_playin_bo3'];
const id=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
const pairKey=x=>[x.primaryAccount,x.additionalAccount].join(':');
const sort=(a,b)=>a<b?-1:a>b?1:0;

export function screenGroupParticipation(rows,accounts) {
  assert(accounts.length>=2&&accounts.every(id)&&new Set(accounts).size===accounts.length,'invalid group accounts');
  const members=new Map(accounts.map(account=>[account,new Set()]));
  const maps=new Map();
  for(const {matchId,accountId,startedAtUs,completedAtUs} of rows) {
    if(!members.has(accountId))continue;
    assert(id(matchId),'invalid match ID');
    const slots=maps.get(matchId)??new Map();
    const previous=slots.get(accountId);
    if(previous) assert.deepEqual(previous,{startedAtUs,completedAtUs},'conflicting match clocks');
    members.get(accountId).add(matchId);
    slots.set(accountId,{startedAtUs,completedAtUs});
    maps.set(matchId,slots);
  }
  const simultaneousMaps=[],timed=[],unknownClockMaps=[],withinMapDuplicates=[];
  for(const [matchId,slots] of maps) {
    if(slots.size>1) withinMapDuplicates.push(matchId);
    const values=[...slots.values()];
    const [{startedAtUs,completedAtUs}]=values;
    assert(values.every(x=>x.startedAtUs===startedAtUs&&x.completedAtUs===completedAtUs),'conflicting same-map clocks');
    if(startedAtUs===null||completedAtUs===null) {unknownClockMaps.push(matchId);continue;}
    const start=BigInt(startedAtUs),end=BigInt(completedAtUs);
    assert(start<end,'invalid map interval');
    timed.push({matchId,start,end});
  }
  timed.sort((a,b)=>sort(a.start,b.start)||sort(a.matchId,b.matchId));
  let active=[];
  for(const next of timed) {
    active=active.filter(row=>row.end>next.start);
    for(const row of active) simultaneousMaps.push([row.matchId,next.matchId]);
    active.push(next);
  }
  const membership=[...maps].sort(([a],[b])=>sort(a,b)).map(([matchId,slots])=>
    [matchId,[...slots].sort(([a],[b])=>sort(a,b))]);
  return {mapsByAccount:Object.fromEntries([...members].map(([account,seen])=>[account,seen.size])),
    mapAccountsSha256:sha(JSON.stringify(membership.map(([matchId,slots])=>[matchId,slots.map(([account])=>account)]))),
    mapClocksSha256:sha(JSON.stringify(membership)),
    uniqueMaps:maps.size,withinMapDuplicates:withinMapDuplicates.sort(),simultaneousMaps,unknownClockMaps:unknownClockMaps.sort()};
}

async function readDatabase(url,database,historyCutoff){
  const db=createDatabase(url);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[meta]}=await sql`SELECT current_database() AS database, now() AS at,
        current_setting('transaction_read_only') AS readonly`.execute(tx);
      assert.equal(meta.database,database);
      assert.equal(meta.readonly,'on');
      const {rows:links}=await sql`SELECT l.id::text AS "decisionId",
        p.id::text AS "primaryDbId", a.id::text AS "additionalDbId",
        p.opendota_account_id::text AS "primaryAccount", a.opendota_account_id::text AS "additionalAccount",
        l.confirmed_at AS "confirmedAt", l.confirmed_at < now() AS "strictlyBeforeSnapshot",
        l.confirmed_at < ${historyCutoff}::timestamptz AS "beforeHistoryCutoff",
        l.source_url LIKE 'https://%' AS "hasSourceReference"
        FROM public.player_comparison_accounts l JOIN public.players p ON p.id=l.primary_id
        JOIN public.players a ON a.id=l.additional_id JOIN public.app_users u ON u.id=l.owner_id
        WHERE u.is_active AND u.account_role='owner'
          AND (l.revoked_at IS NULL OR l.revoked_at>now())
        ORDER BY p.opendota_account_id,a.opendota_account_id,l.id`.execute(tx);
      const accounts=[...new Set(links.flatMap(l=>[l.primaryAccount,l.additionalAccount]).filter(id))];
      const proofs=accounts.length?await readAccountEvidence(tx,accounts):[];
      const evidenceAt=proofs.filter(r=>Date.parse(r.fetchedAt)<meta.at.getTime());
      const owners=new Map(accounts.map(account=>[account,resolveIdentity(evidenceAt,account,null)]));
      const records=links.map(l=>({...l,confirmedAt:l.confirmedAt.toISOString(),
        liveIdentitiesVerified:owners.get(l.primaryAccount)?.status==='verified'&&owners.get(l.primaryAccount).playerId===l.primaryDbId&&
          owners.get(l.additionalAccount)?.status==='verified'&&owners.get(l.additionalAccount).playerId===l.additionalDbId}));
      const {rows:participation}=await sql`SELECT DISTINCT m.id::text AS "matchId", mp.source_account_id::text AS "accountId",
        (extract(epoch from m.started_at)*1000000)::bigint::text AS "startedAtUs",
        CASE WHEN m.duration_seconds>0 THEN ((extract(epoch from m.started_at)+m.duration_seconds)*1000000)::bigint::text END AS "completedAtUs"
        FROM match_players mp JOIN matches m ON m.id=mp.match_id
        WHERE mp.source_account_id=ANY(${accounts}::bigint[]) AND m.is_pro IS TRUE AND m.started_at<now()
        ORDER BY 1,2`.execute(tx);
      return {database,readOnly:true,observedAt:meta.at.toISOString(),links:records,participation};
    });
  }finally{await db.destroy();}
}
function frozenRows(history,accounts){
  return history.maps.flatMap(m=>[...m.teamA,...m.teamB].filter(p=>accounts.includes(p.accountId)).
    map(p=>({matchId:m.matchId,accountId:p.accountId,startedAtUs:m.startedAtUs,completedAtUs:m.completedAtUs})));
}
async function audit(){
  const url=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!url.searchParams.has('host')&&!url.searchParams.has('options'));
  assert.equal(url.pathname,'/'+dbNames[0],'unexpected PC2 working database');
  const historyBytes=await readFile(new URL('epl-bo3-history-candidate-'+historySha+'.json.gz',dir));
  assert.equal(sha(historyBytes),historySha);
  const history=JSON.parse(gunzipSync(historyBytes));
  assert.equal(history.usage,'future-window-preparation');
  assert.equal(history.maps.length,1418);
  assert.equal(new Set(history.maps.map(m=>m.matchId)).size,1418);
  assert.equal(history.r2.sha256,r2HistorySha);
  assert.equal(sha(await readFile(new URL('.tools/dl30-playoff-history-r2.gz',root))),r2HistorySha);
  const old=await pinned(fileURLToPath(new URL('bo3-account-groups-'+oldManifestSha+'.json',dir)),oldManifestSha);
  assert.equal(old.format,'bo3-confirmed-account-groups-v1');
  const reads=await Promise.all(dbNames.map(database=>{
    const target=new URL(url);target.pathname='/'+database;return readDatabase(target.href,database,history.evidenceCutoff);
  }));
  const present=reads.map(r=>new Map(r.links.map(l=>[pairKey(l),l])));
  const {owners}=verifiedLinks({evidence:history.identities.filter(row=>row.fetchedAt<history.evidenceCutoff)});
  const results=[];
  for(const key of [...new Set(present.flatMap(m=>[...m.keys()]))].sort()) {
    const decisions=present.map(m=>m.get(key)??null);
    const {primaryAccount,additionalAccount}=decisions.find(Boolean);
    const accounts=[primaryAccount,additionalAccount];
    const primaryId=owners.get(primaryAccount),additionalId=owners.get(additionalAccount);
    const reasons=[];
    if(!decisions.every(Boolean)) reasons.push('decision_missing_in_one_database');
    if(decisions.some(d=>d&&(!d.strictlyBeforeSnapshot||!d.hasSourceReference||!d.liveIdentitiesVerified)))
      reasons.push('decision_or_current_identity_unverified');
    if(!primaryId||!additionalId||primaryId===additionalId) reasons.push('frozen_identity_missing_or_conflicting');
    if(decisions.some(d=>d&&!d.beforeHistoryCutoff)) reasons.push('decision_after_history_cutoff');
    const validAccounts=accounts.every(id)&&new Set(accounts).size===2;
    const frozen=validAccounts?screenGroupParticipation(frozenRows(history,accounts),accounts):null;
    const local=validAccounts?Object.fromEntries(reads.map(r=>[r.database,screenGroupParticipation(r.participation,accounts)])):null;
    const sameMapAccounts=Boolean(frozen&&Object.values(local).every(value=>value.mapAccountsSha256===frozen.mapAccountsSha256));
    const sameMapClocks=Boolean(sameMapAccounts&&Object.values(local).every(value=>value.mapClocksSha256===frozen.mapClocksSha256));
    if(sameMapAccounts&&!sameMapClocks) reasons.push('frozen_local_clock_conflict');
    if(!frozen||accounts.some(account=>!frozen.mapsByAccount[account]))reasons.push('missing_frozen_account_maps');
    for(const [scope,value] of Object.entries({frozen,...local})) {
      if(value&&(value.withinMapDuplicates.length||value.simultaneousMaps.length)) reasons.push('overlap:'+scope);
      if(value?.unknownClockMaps.length) reasons.push('incomplete_clocks:'+scope);
    }
    const beforeR2Freeze=decisions.every(d=>d&&d.confirmedAt<history.r2.frozenAt);
    results.push({primaryAccount,additionalAccount,primaryHistoryId:primaryId??null,additionalHistoryId:additionalId??null,
      decisions:decisions.map((row,i)=>({database:reads[i].database,row})),frozen,local,sameMapAccounts,sameMapClocks,beforeR2Freeze,
      status:reasons.length?'needs_review':'compatible_for_future_manifest',reasons});
  }
  const linkRows=results.filter(r=>r.status==='compatible_for_future_manifest').
    map(r=>({primaryAccount:r.primaryAccount,additionalAccount:r.additionalAccount,
      primaryId:r.primaryHistoryId,additionalId:r.additionalHistoryId,
      confirmedAt:r.decisions.map(d=>d.row.confirmedAt).sort().at(-1)}));
  let jointlyValid=null;
  if(linkRows.length) {
    try{groupBo3History(history.maps,String(BigInt(Date.parse(history.evidenceCutoff))*1000n),linkRows);jointlyValid=true;}
    catch{jointlyValid=false;}
  }
  const stable={historySha,historyMaps:history.maps.length,historyCutoff:history.evidenceCutoff,r2HistorySha,
    r2FrozenAt:history.r2.frozenAt,previousManifest:{sha256:oldManifestSha,historySha256:old.historySha256,asOf:old.evidenceCutoff,
      links:old.links.length,samePairs:JSON.stringify(old.links.map(pairKey).sort())===JSON.stringify(results.map(pairKey).sort())},
    results,jointlyValid};
  const out={format:'bo3-confirmed-account-history-readonly-audit-v1',status:'audit_only_not_registered',
    operator:'PC 2',databaseReads:reads.map(({database,readOnly,observedAt})=>({database,readOnly,observedAt})),
    ...stable,projectionSha256:sha(JSON.stringify(stable)),groupManifestCreated:false,forecastsCreated:false};
  const bytes=JSON.stringify(out,null,2)+'\n';
  const file=new URL('bo3-1418-confirmed-account-audit-'+sha(bytes)+'.json',dir);
  await writeFile(file,bytes,{flag:'wx'});
  assert.equal(sha(await readFile(file)),sha(bytes));
  console.log(JSON.stringify({path:fileURLToPath(file),sha256:sha(bytes),projectionSha256:out.projectionSha256,
    historyMaps:out.historyMaps,reads:out.databaseReads,jointlyValid,old:out.previousManifest,
    links:results.map(({primaryAccount,additionalAccount,status,reasons,frozen,local,sameMapAccounts,sameMapClocks,beforeR2Freeze})=>
      ({primaryAccount,additionalAccount,status,reasons,frozen,local,sameMapAccounts,sameMapClocks,beforeR2Freeze}))}));
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  assert.equal(process.argv.length,2,'this audit uses the exact pinned local history');
  await audit();
}
