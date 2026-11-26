import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {freezeV1ReleaseInventory,prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {canonicalContextJson} from '../../packages/db/dist/temporal.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';

const pins={
  original:['.tools/s309-development-inventory-r1.json','ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'],
  expanded:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  reference:['docs/evidence/s3-09-calibration-replication.json','fa6fd6fd8d85113a26c8088f6018229bd5c5d80c7d5af91eaa6fd010a6da8510']
};
const editions=['19696','19719','19785'];
const halfLifeDays=90, dayUs=86400000000;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function load([path,digest]){
  const bytes=await readFile(path);assert.equal(sha(bytes),digest,path);return JSON.parse(bytes);
}
export function freshRating(rating,ageDays){
  assert(Number.isFinite(rating)&&Number.isFinite(ageDays)&&ageDays>=0);
  return 1500+(rating-1500)*2**(-ageDays/halfLifeDays);
}
export function playerAges(cutoff,used,byId,players){
  const ends=new Map();
  for(const id of used){
    const map=byId.get(id),end=BigInt(map.completedAtUs);
    assert(end<BigInt(cutoff),'history at or after series start');
    for(const p of [...map.teamA,...map.teamB]){
      const key=p.playerId+'/'+p.accountId;
      if(!ends.has(key)||ends.get(key)<end)ends.set(key,end);
    }
  }
  return players.map(p=>{
    const end=ends.get(p.playerId+'/'+p.accountId);
    assert(end!==undefined,'rated player without prior map');
    return Number(BigInt(cutoff)-end)/dayUs;
  });
}
export function archive(raw){
  assert.equal(raw.source.syntheticOnly,false);
  // Some inventory receipts predate the requested warmup. Remove them before outcome processing.
  assert(raw.source.request.fromAt==='2024-01-01T00:00:00.000Z');
  const candidates=raw.source.candidates.filter(m=>BigInt(m.startedAtUs)>=1704067200000000n);
  const ids=new Set(candidates.map(m=>m.matchId));
  const {fingerprint,...body}=raw;
  const scoped=freezeV1ReleaseInventory({...body,source:{...body.source,candidates},metadata:body.metadata.filter(m=>ids.has(m.matchId))});
  const {history}=prepareReleaseHistory(scoped),byId=new Map(history.maps.map(m=>[m.matchId,m]));
  return {history,byId,metadata:raw.metadata,candidates:raw.source.candidates.length};
}
function scoreSnapshot(result,scenario,archive){
  if(result.status!=='ready')return {status:'unavailable',reasons:result.reasons};
  const players=[...result.teamA,...result.teamB],used=result.history.usedMatchIds;
  const ages=playerAges(scenario.cutoffAtUs,used,archive.byId,players);
  const adjusted=players.map((p,i)=>freshRating(p.rating,ages[i]));
  const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
  return {status:'ready',used,ages,difference:result.features.eloDifference,adjusted:mean(adjusted.slice(0,5))-mean(adjusted.slice(5))};
}
export function featureSnapshotReader(archive,excluded){
  const eligible=archive.history.maps.filter(m=>!excluded.has(m.matchId));
  const {sourceFingerprint,...body}=archive.history;
  let priorCount=-1,builder;
  return scenario=>{
    const cutoff=BigInt(scenario.cutoffAtUs);
    const maps=eligible.filter(m=>BigInt(m.completedAtUs)<cutoff && BigInt(m.startedAtUs)<cutoff);
    // With fixed exclusions these sets are nested by cutoff: equal counts imply identical membership.
    if(maps.length!==priorCount){
      const scoped={...body,maps};
      builder=createV1FeatureBuilder({...scoped,sourceFingerprint:sha(canonicalContextJson(scoped))});
      priorCount=maps.length;
    }
    return builder(scenario);
  };
}
function snapshotReader(archive,excluded){
  const read=featureSnapshotReader(archive,excluded);
  return scenario=>scoreSnapshot(read(scenario),scenario,archive);
}
function ageSummary(sets){
  const sorted=sets.flat().sort((a,b)=>a-b);
  const quantile=q=>sorted.length?sorted[Math.ceil(q*sorted.length)-1]:null;
  return {series:sets.length,playerAppearances:sorted.length,medianDays:quantile(0.5),p90Days:quantile(0.9),
    maxDays:sorted.at(-1)??null,playersOver30:sorted.filter(a=>a>30).length,seriesAnyOver30:sets.filter(a=>a.some(d=>d>30)).length};
}
export function summarizeComparison(rows){
  const common=rows.filter(r=>r.original?.status==='ready'&&r.expanded?.status==='ready');
  const scores=(archive,field)=>forecastMetrics(common.map(r=>({probability:eloLink(r[archive][field]),teamAWon:r.teamAWon})));
  return {played:rows.length,originalReady:rows.filter(r=>r.original?.status==='ready').length,
    expandedReady:rows.filter(r=>r.expanded?.status==='ready').length,paired:common.length,
    freshness:Object.fromEntries(['original','expanded'].map(k=>[k,ageSummary(common.map(r=>r[k].ages))])),
    shorterGap:common.reduce((n,r)=>n+r.expanded.ages.filter((age,i)=>age<r.original.ages[i]).length,0),
    longerGap:common.reduce((n,r)=>n+r.expanded.ages.filter((age,i)=>age>r.original.ages[i]).length,0),
    moreHistory:common.filter(r=>r.added>0).length,droppedHistory:common.filter(r=>r.removed>0).length,
    scores:{original:scores('original','difference'),expanded:scores('expanded','difference'),recency90:scores('expanded','adjusted'),
      constant:forecastMetrics(common.map(r=>({probability:0.5,teamAWon:r.teamAWon})))}};
}
export async function compare(){
  const reference=await load(pins.reference),corpus=await load(pins.corpus);
  assert(reference.purpose==='development_only' && reference.independent===false && reference.deployable===false);
  assert.deepEqual(Object.keys(reference.editions),editions);
  const original=archive(await load(pins.original)),expanded=archive(await load(pins.expanded));
  const excluded=new Set([...original.metadata,...expanded.metadata].filter(m=>editions.includes(m.leagueId)).map(m=>m.matchId));
  const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
  const audited=new Map(corpus.audit.rows.map(r=>[r.providerSeriesId,r]));
  for(const s of reference.series)for(const id of s.mapIds)excluded.add(id);
  for(const g of groups.values())if(g.maps.some(m=>editions.includes(m.externalLeague)))for(const id of g.mapIds)excluded.add(id);
  const originalSnapshot=snapshotReader(original,excluded),expandedSnapshot=snapshotReader(expanded,excluded);
  const rows=[];
  for(const s of reference.series){
    const row={edition:s.edition,nodeId:s.nodeId,seriesId:s.localSeriesId};rows.push(row);
    if(s.membershipReasons.some(r=>r!=='SOURCE_AFTER_CORPUS_SNAPSHOT')||!s.localSeriesId){
      assert(!Number.isFinite(s.difference));row.reasons=s.reasons;continue;
    }
    const g=groups.get(s.localSeriesId),audit=audited.get(s.localSeriesId);
    assert(audit?.independence==='exposed'&&audit.terminalObserved);
    assert.deepEqual(s.mapIds.toSorted(),g.mapIds.toSorted());
    const first=g.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt))[0];
    const m=original.byId.get(first.id);
    if(!m){assert(!Number.isFinite(s.difference));row.reasons=['FIRST_MAP_LINEUP_UNAVAILABLE'];continue;}
    assert.equal(m.startedAtUs,String(BigInt(Date.parse(first.startedAt))*1000n));
    const teams=[g.teamAId,g.teamBId].sort((a,b)=>Number(a)-Number(b));assert(teams.includes(audit.observedWinnerTeamId));
    row.teamAWon=teams[0]===audit.observedWinnerTeamId;
    const radiantA=first.radiant===teams[0];assert(teams.includes(first.radiant));
    const scenario={schemaVersion:1,targetMatchId:first.id,cutoffAtUs:m.startedAtUs,teamA:radiantA?m.teamA:m.teamB,
      teamB:radiantA?m.teamB:m.teamA,lineup:{basis:'actual_lineup_reconstructed',source:'verified-map-receipt:'+m.outcomeReceiptId,
        selectedAtUs:m.fetchedAtUs,revision:sha(JSON.stringify([first.id,m.teamA,m.teamB]))}};
    row.original=originalSnapshot(scenario);
    assert.equal(row.original.status==='ready',Number.isFinite(s.difference),'original coverage mismatch '+s.localSeriesId);
    if(row.original.status==='ready'){
      assert.equal(row.teamAWon,s.teamAWon);assert(Math.abs(row.original.difference-s.difference)<1e-9,'original Elo mismatch');
    }
    row.expanded=expandedSnapshot(scenario);
    if(row.original.used&&row.expanded.used){
      const old=new Set(row.original.used),fresh=new Set(row.expanded.used);
      row.added=row.expanded.used.filter(id=>!old.has(id)).length;
      row.removed=row.original.used.filter(id=>!fresh.has(id)).length;
    }
    for(const state of [row.original,row.expanded])if(state.used){state.historyMaps=state.used.length;delete state.used;}
  }
  assert.equal(rows.length,144);assert.equal(new Set(rows.map(s=>s.edition+'/'+s.nodeId)).size,rows.length);
  const pooled=summarizeComparison(rows);assert.equal(pooled.originalReady,128);
  return {format:'bo3-development-recency-v1',purpose:'development_only',independent:false,deployable:false,
    preregistration:'1a3256a',halfLifeDays,inputs:pins,excludedMapIds:excluded.size,inventoryMaps:[original.candidates,expanded.candidates],
    pooled,editions:Object.fromEntries(editions.map(id=>[id,summarizeComparison(rows.filter(r=>r.edition===id))])),rows};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [out]=process.argv.slice(2);assert(out);
  const report=await compare();await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report.pooled));
}
