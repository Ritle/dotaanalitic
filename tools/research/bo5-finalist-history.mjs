import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {lineup} from './review-earlier-bo3-history.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';

const dir = '.tools/bo5-finalists-20261128';
const parent = '.tools/bo5-inventory-20261128/';
const parentSha = '109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const numberId = id => typeof id === 'string' && /^[1-9]\d*$/.test(id);
function pinned(path, expected) {
  const bytes = readFileSync(path);
  assert.equal(sha(bytes),expected,path);
  return JSON.parse(bytes);
}
function targetsFromArchive() {
  const archive = pinned(parent+'s3-09-bo5-archive-20261128.json',parentSha);
  const slots = pinned(parent+'first-map-slots.json',archive.inputs[parent+'first-map-slots.json']).rows;
  const years = {2020:'2020-calendar-input',2021:'2021-calendar-input',2022:'liquipedia-tier-list-crosscheck',2023:'earlier-elo-input'};
  const clocks = new Map();
  for (const [year,name] of Object.entries(years)) {
    const path = '.tools/s3-09-'+(year==='2022'?'':'bo3-')+name+'.json';
    const file = pinned(path,archive.inputs[path]);
    for (const map of (file.maps ?? file.metadata).rows) clocks.set(map.match_id,map);
  }
  const targets = archive.meetings.filter(m => m.playedBeforeCutoff && m.valveList && m.archivedFiveEach &&
    m.stage==='Playoffs' && ['final','grand_final'].includes(m.round) && !m.overlap && !m.priorPlacementReview).map(m => {
    const first = clocks.get(m.mapIds[0]);
    assert(m.mapIds.every(id => {
      const map = clocks.get(id);
      return map && String(map.series_id)===m.openDotaSeriesId && String(map.leagueid)===m.leagueId &&
        Number(map.start_time)>=Number(first.start_time);
    }));
    const accounts = lineup(slots.filter(p => p.match_id===first.match_id));
    assert(accounts && accounts.every(id => BigInt(id)<4294967295n));
    return {id:m.id,name:m.name,league:m.leagueId,series:m.openDotaSeriesId,maps:m.mapIds,start:Number(first.start_time),accounts};
  });
  assert.equal(targets.length,11);
  return targets;
}

export function historyQuery(t,excluded) {
  assert(Number.isSafeInteger(t.start) && t.start>0 && t.accounts.length===10 && new Set(t.accounts).size===10 &&
    t.accounts.every(numberId) && excluded.length && excluded.every(numberId));
  // All qualifying maps, even those whose slots turn out to be incomplete.
  return `WITH eligible AS (
    SELECT DISTINCT m.match_id,m.series_id,m.leagueid,m.start_time,m.duration
    FROM player_matches a JOIN matches m ON m.match_id=a.match_id JOIN leagues l ON l.leagueid=m.leagueid
    WHERE a.account_id IN (${t.accounts.join(',')}) AND m.leagueid NOT IN (${excluded.join(',')})
      AND m.start_time>0 AND m.duration>0 AND m.start_time+m.duration<${t.start}
      AND m.series_id>0 AND m.radiant_team_id>0 AND m.dire_team_id>0 AND m.radiant_team_id<>m.dire_team_id
      AND l.tier IN ('professional','premium') AND m.lobby_type=1 AND m.radiant_win IS NOT NULL
  ), finished AS (
    SELECT series_id FROM matches WHERE series_id IN (SELECT series_id FROM eligible)
    GROUP BY series_id HAVING bool_and(coalesce(start_time>0 AND duration>0 AND start_time+duration<${t.start},false))
  )
  SELECT m.match_id::text AS id,m.series_id::text AS series,m.leagueid::text AS league,m.start_time,m.duration,
    (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
       FROM player_matches p WHERE p.match_id=m.match_id) AS slots,count(*) OVER()::int AS total
    FROM eligible m JOIN finished USING(series_id) ORDER BY m.match_id`;
}

export function summarizeHistory(t,rows,identities,excluded) {
  const counts = new Map(t.accounts.map(a => [a,{account:a,playerId:identities[a] ?? null,maps:0,verifiedMaps:0}]));
  const seen = new Set();
  for (const row of rows) {
    assert(numberId(row.id) && !seen.has(row.id) && numberId(row.series) && numberId(row.league));
    seen.add(row.id);
    assert(!excluded.includes(row.league) && row.series!==t.series && !t.maps.includes(row.id));
    assert(Number.isSafeInteger(row.start_time) && Number.isSafeInteger(row.duration) && row.start_time>0 &&
      row.duration>0 && row.start_time+row.duration<t.start);
    const ten = lineup((row.slots ?? []).map(([player_slot,account_id]) => ({player_slot,account_id})));
    if (!ten || ten.some(a=>BigInt(a)>=4294967295n)) continue;
    const canonical = ten.map(a => identities[a]);
    const verified = canonical.every(Boolean) && new Set(canonical).size===10;
    for (const a of ten) {
      const c = counts.get(a);
      if (c) { c.maps++; if (verified) c.verifiedMaps++; }
    }
  }
  const players = [...counts.values()];
  const resolved = players.filter(p=>p.playerId);
  return {...t,players,sourceMaps:rows.length,minimumMaps:Math.min(...players.map(p=>p.maps)),
    verifiedTargets:resolved.length,minimumVerifiedMaps:Math.min(...players.map(p=>p.verifiedMaps)),
    historyReady:resolved.length===10 && new Set(resolved.map(p=>p.playerId)).size===10 && players.every(p=>p.verifiedMaps>=5)};
}

function inspectExposure(targets,shared) {
  const sources = {};
  function add(name, maps, series=[], panda=[]) {
    const sets = [maps,series,panda].map(ids=>new Set(ids));
    sources[name] = targets.filter(t=>t.maps.some(m=>sets[0].has(m))||sets[1].has(t.series)||sets[2].has(t.id)).map(t=>t.id);
  }
  add('sharedRegistry',shared.inventory.mapIds,shared.inventory.openDotaSeriesIds,shared.inventory.pandaScoreMeetingIds);
  const hashes = {};
  for (const [pc,file] of [['pc1','docs/evidence/s3-09-series-exposure-review-r3.json'],['pc2','.tools/series-bo3-pc2-r13-verified.json']]) {
    const bytes=readFileSync(file), review=JSON.parse(bytes), keys=review.seriesKeys.map(k=>JSON.parse(k));
    hashes[file]=sha(bytes);
    add(pc+'ReviewedIds',review.mapIds,keys.filter(k=>k[0]==='opendota').map(k=>k[1]),keys.filter(k=>k[0]==='pandascore').map(k=>k[1]));
    const historyPath='.tools/research-history-'+pc+'-20261123-restore/files/.tools/research-history-'+pc+'-20261123-inventory.json';
    const historyBytes=readFileSync(historyPath);
    hashes[historyPath]=sha(historyBytes);
    add(pc+'History',JSON.parse(historyBytes).metadata.map(m=>m.matchId));
  }
  const pc2Path='.tools/series-pc2-offline-reconciliation-20261123.json';
  const pc2=pinned(pc2Path,'ffe555e2212658b7323e28bf6c959e9e68d25e1c605f73c4c9c3a81c7431dbd2');
  add('pc2Additional',pc2.allAdditionalToOffline.maps,pc2.allAdditionalToOffline.openDota,pc2.allAdditionalToOffline.pandaScore);
  const catalogPath='.tools/research-file-catalog-20261123.json';
  const catalog=pinned(catalogPath,'e936d10c420aa5196e6df749ba8eefa734f5d15a55cf6019f6f91626f2312bf0');
  const evidenceFiles=readdirSync('docs/evidence').filter(name=>name.endsWith('.json')).sort();
  const mentions=[];
  for (const name of evidenceFiles) {
    const bytes=readFileSync('docs/evidence/'+name), text=bytes.toString('utf8');
    for(const t of targets) if(t.maps.some(id=>new RegExp('(?<![0-9])'+id+'(?![0-9])').test(text)))
      mentions.push({id:t.id,file:name});
  }
  const pathHits=catalog.files.flatMap(f=>f.sourcePaths.flatMap(p=>targets.filter(t=>t.maps.some(id=>p.path.includes(id)))
    .map(t=>({id:t.id,pc:p.pc,file:p.path}))));
  return {revisions:shared.revisions,checkedAt:shared.observedAt,sources,hashes,evidenceFiles:evidenceFiles.length,
    mentions,catalogEntries:catalog.files.length,pathHits,pc2CompleteGlobalInventory:pc2.completeGlobalInventory,
    independentSeriesAdmitted:0};
}

async function capture() {
  mkdirSync(dir,{recursive:true});
  const targets=targetsFromArchive(), excluded=targets.map(t=>t.league);
  const exposure=inspectExposure(targets,await sharedExposure(process.env.RESEARCH_DATABASE_URL));
  const db=createDatabase(process.env.DATABASE_URL);
  const pages=[];
  try {
    const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    for (const t of targets) {
      const query=historyQuery(t,excluded), path=dir+'/'+sha(query)+'.json';
      if(!existsSync(path)) {
        const page=await requestExplorer(query,budget);
        const result=JSON.parse(page.body);
        assert.equal(result.err,null);
        assert(result.rows.length===result.rowCount && result.rows.every(r=>r.total===result.rowCount));
        writeFileSync(path,JSON.stringify(page),{flag:'wx'});
        await delay(1300);
      }
      const page=JSON.parse(readFileSync(path));
      assert.equal(page.query,query);assert.equal(sha(page.body),page.sha256);
      const result=JSON.parse(page.body);
      assert.equal(result.err,null);assert.equal(result.rows.length,result.rowCount);
      assert(result.rows.every(r=>r.total===result.rowCount));
      pages.push({id:t.id,querySha256:sha(query),bodySha256:page.sha256,fetchedAt:page.fetchedAt,rows:result.rows});
      console.log(t.id,result.rows.length);
    }
    const identities=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows}=await sql`SELECT external_account_id AS id FROM player_account_evidence
        UNION SELECT external_account_id FROM player_external_accounts WHERE provider IN ('opendota','stratz') ORDER BY id`.execute(tx);
      const now=new Date().toISOString();
      const evidence=(await readAccountEvidence(tx,rows.map(r=>r.id))).filter(r=>r.fetchedAt<=now &&
        (!r.knownAt||r.knownAt<=now) && (!r.eventAt||r.eventAt<=now));
      const byAccount=Object.groupBy(evidence,r=>r.externalAccountId);
      const byPlayer=Map.groupBy(evidence.filter(r=>r.status==='verified'),r=>r.playerId);
      const bindings={};
      for(const [a,obs] of Object.entries(byAccount)) {
        const resolved=resolveIdentity(obs,a,null);
        if(resolved.status==='verified' && new Set(byPlayer.get(resolved.playerId).map(r=>r.externalAccountId)).size===1)
          bindings[a]=resolved.playerId;
      }
      const {rows:[row]}=await sql`SELECT revision::text FROM identity_registry_state WHERE singleton`.execute(tx);
      return {checkedAt:now,revision:row.revision,bindings};
    });
    return {format:'bo5-finalist-history-input-v1',parentSha,targets,excluded,exposure,identities,pages};
  } finally {await db.destroy();}
}
export function review(input) {
  assert.equal(input.parentSha,parentSha);
  assert.deepEqual(input.excluded,input.targets.map(t=>t.league));
  assert(input.targets.length===11 && new Set(input.targets.map(t=>t.id)).size===11 && input.pages.length===11);
  const finals=input.targets.map((t,i)=>{
    const page=input.pages[i];
    assert.equal(page.id,t.id);assert.equal(page.querySha256,sha(historyQuery(t,input.excluded)));
    return summarizeHistory(t,page.rows,input.identities.bindings,input.excluded);
  });
  return {format:'bo5-finalist-history-review-v1',parentSha,identityRevision:input.identities.revision,
    exposure:input.exposure,finals,independentSeriesAdmitted:0};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,path,hash]=process.argv.slice(2);
  if(mode==='capture') {
    const file=dir+'/s3-09-bo5-finalist-input.json';
    assert(!existsSync(file));
    const input=await capture();review(input);
    writeFileSync(file,JSON.stringify(input)+'\n',{flag:'wx'});
  } else {
    assert.equal(mode,'review');
    console.log(JSON.stringify(review(pinned(path,hash)),null,2));
  }
}
