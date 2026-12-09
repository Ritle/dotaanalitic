import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {databaseIds} from './review-series-exposure.mjs';
import {fromKeys, sharedExposure} from './shared-exposure.mjs';
import {pinned, sha} from './research-inputs.mjs';

const root = new URL('../../', import.meta.url);
const ed = 'docs/evidence/s3-09-';
const input = {
  panel: ['.tools/pc1-bo3-exposure-capacity-r1.json', '9668b68cb4b59ac5d3a2099ec89d2bdc301c5e369aaf1fe50e2c1c2e1dff06f6'],
  archive: [ed+'pc1-seven-archives-20261207.json', '58fe04e8d32ee1e014e34cf39abf2334bb5dbf39232051483f9f76a5b7a32609'],
  extension: [ed+'bo3-2025-meeting-exposure.json', '15283f91d4f5762c8b9b0d0ade9aa7a9f173bae7909483d1cdb7b12d4089a3bd'],
  tiers: [ed+'pc2-tier-calendar-index-20261207.json', '4e274b807470d3c12664c6f97fa9fd28909e2652700686eac142a92684768e3f'],
  policy: [ed+'direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f']
};
const historySha = '90dc15da34a95ed57618ceedc598d942243a94f7f02f3f96df7e3da73eff2046';
const namespaces = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const distinct = values => new Set(values).size === values.length;
const ordered = values => [...new Set(values)].sort();
const counts = s => Object.fromEntries(namespaces.map(k=>[k,s[k].size]));
const sets = s => Object.fromEntries(namespaces.map(k=>{
  assert(Array.isArray(s[k]) && s[k].every(id), 'invalid ID inventory');
  return [k,new Set(s[k])];
}));
const membership = ({meetingId,seriesId,mapIds}, editionId) => {
  assert([meetingId,seriesId,editionId].every(id) && [2,3].includes(mapIds.length) &&
    mapIds.every(id) && distinct(mapIds), 'incomplete candidate membership');
  return {editionId,meetingId,seriesId,mapIds};
};

export function screenCandidate(row,compare,tier2) {
  const hits = Object.fromEntries(Object.entries(compare).flatMap(([source,inv])=>{
    const hit = {meeting:inv.pandaScoreMeetingIds.has(row.meetingId),series:inv.openDotaSeriesIds.has(row.seriesId),
      maps:row.mapIds.filter(i=>inv.mapIds.has(i))};
    return hit.meeting || hit.series || hit.maps.length ? [[source,hit]] : [];
  }));
  return {...row,hits,status:tier2.has(row.editionId)?'tier2_excluded':Object.keys(hits).length?'known_overlap':'no_recorded_overlap'};
}

async function capture(path) {
  const local = new URL(process.env.DATABASE_URL);
  assert.equal(local.pathname,'/dota_analytics_current');
  assert(['127.0.0.1','localhost','[::1]'].includes(local.hostname), 'local databases only');
  const dedicated = new URL(local); dedicated.pathname = '/pc2_epl_playin_bo3';
  const [registry,main,epl] = await Promise.all([
    sharedExposure(process.env.RESEARCH_DATABASE_URL),databaseIds(local.href),databaseIds(dedicated.href)
  ]);
  const project = x=>fromKeys(x.maps,[...x.openDota,...x.panda]);
  await writeFile(path, JSON.stringify({registry,localMain:project(main),localEpl:project(epl)},null,2)+'\n',{flag:'wx'});
}

async function screen(capturePath, reportPath) {
  const [cap, sources, oldPc2, bytes] = await Promise.all([
    readFile(capturePath),
    Promise.all(Object.entries(input).map(async ([name,args])=>[name,await pinned(...args)])),
    frozenExposures(),
    readFile(new URL('.tools/epl-monitor-preparation/epl-bo3-history-candidate-'+historySha+'.json.gz',root))
  ]);
  assert.equal(sha(bytes),historySha);
  const history=JSON.parse(gunzipSync(bytes)).maps.map(({matchId,seriesKey})=>({matchId,seriesKey}));
  assert.equal(history.length,1418);
  assert(history.every(m=>id(m.matchId) && /^opendota:[1-9]\d{0,18}$/.test(m.seriesKey)));
  const {panel,archive,extension,tiers,policy}=Object.fromEntries(sources);
  assert.equal(policy.scope.completedBefore,panel.cutoff);
  const {registry,localMain,localEpl}=JSON.parse(cap);
  const priorRevisions=ordered([...panel.registryRevisions,...extension.registry.revisions]);
  assert(registry.observedAt>=extension.registry.observedAt &&
    priorRevisions.every(rev=>registry.revisions.includes(rev)), 'registry does not extend PC1 evidence');
  const compare={
    registry:sets(registry.inventory), localMain:sets(localMain), localEpl:sets(localEpl), frozenPc2:oldPc2,
    history1418:sets({mapIds:history.map(m=>m.matchId),openDotaSeriesIds:history.map(m=>m.seriesKey.slice(9)),pandaScoreMeetingIds:[]})
  };
  const old=archive.editions.flatMap(e=>{
    const disclosures=new Set([...e.newFromRoutes,...e.newWinnerFieldHits]);
    const rows=panel.rows.filter(r=>r.editionId===e.editionId && r.status==='no_recorded_overlap' && !disclosures.has(r.meetingId));
    assert.equal(rows.length,e.remainingMaximum);
    return rows.map(r=>membership(r,e.editionId));
  });
  assert.equal(old.length,extension.priorMaximum);
  const tier2 = new Set(tiers.tierCorrections.filter(x=>x.tier===2).map(x=>x.leagueId));
  const recent = extension.editions.flatMap(e=>e.candidates
    .filter(x=>x.status==='no_recorded_overlap').map(x=>membership(x,e.leagueId)));
  assert.equal(recent.length,extension.addedMaximum);
  const candidates = [...old,...recent];
  assert.equal(candidates.length,extension.combinedMaximum);
  for (const k of ['meetingId','seriesId']) assert(distinct(candidates.map(x=>x[k])),'candidate overlap '+k);
  assert(distinct(candidates.flatMap(x=>x.mapIds)), 'candidate map overlap');
  const rows = candidates.map(row=>screenCandidate(row,compare,tier2));
  const held = s=>rows.filter(r=>r.status===s);
  const remaining=held('no_recorded_overlap');
  const panelPlayed=extension.combinedPlayed-extension.editions.filter(e=>tier2.has(e.leagueId))
    .reduce((n,e)=>n+e.finishedBo3,0);
  const metrics=policy.evaluation;
  assert.equal(metrics.minimumSeriesPerFormat,extension.minimumSeries);
  const report={format:'bo3-pc1-history-id-recheck-v1', cutoff:panel.cutoff,
    inputs:Object.fromEntries(Object.entries(input).map(([k,[,digest]])=>[k,digest])),
    historySha, captureSha256:sha(cap),registryObservedAt:registry.observedAt,
    registryRevisions:registry.revisions,inventoryCounts:Object.fromEntries(Object.entries(compare).map(([k,v])=>[k,counts(v)])),
    counts:{start:candidates.length,tier2Excluded:held('tier2_excluded').length,knownOverlap:held('known_overlap').length,
      maximumRemaining:remaining.length,representedEditions:ordered(remaining.map(x=>x.editionId)),panelPlayed,
      minimum:metrics.minimumSeriesPerFormat,minimumCoverage:metrics.minimumCoverage,
      shortfallAtLeast:metrics.minimumSeriesPerFormat-remaining.length},
    rows,completeGlobalInventory:false,independentlyAdmitted:0,registrationPerformed:false,scoringPerformed:false,
    targetOutcomesRead:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(reportPath,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),counts:report.counts, inventoryCounts:report.inventoryCounts,
    byEdition:[...Map.groupBy(rows,x=>x.editionId)].map(([key,v])=>[key,Object.fromEntries([...Map.groupBy(v,x=>x.status)].map(([k,w])=>[k,w.length]))]),
    bySource:Object.keys(compare).map(k=>[k,held('known_overlap').filter(row=>k in row.hits).length])}));
}

async function main() {
  const [command,file,out,...extra]=process.argv.slice(2);
  assert(file && !extra.length && ((command==='capture'&&!out)||(command==='screen'&&out)), 'usage: capture ID_FILE | screen ID_FILE REPORT');
  if(command==='capture') await capture(file); else await screen(file,out);
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) main().catch(error=>{
  console.error(error.name==='AssertionError' ? error.message : /^[A-Z0-9_]{2,24}$/.test(error.code??'') ? error.code : 'BO3 ID audit failed');
  process.exitCode=1;
});
