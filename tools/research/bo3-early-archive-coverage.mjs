import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  confirmed:['.tools/s309-bo3-early-pair-history-r1.json','57b338f3c56c28bf34a0c85f0725348e9cfc7fc82bac063d993c603b9ff741c3'],
  archives:{
    development:['.tools/s309-development-inventory-r1.json','ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'],
    wallachia:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
    pc2:['.tools/research-history-pc2-20261123-restore/files/.tools/research-history-pc2-20261123-inventory.json','c14c493b62c919cb3b4edac56f255892c36319413fe2ae28ac82830cf6b7b5bb'],
    latest:['.tools/dl30-history-after-import-20261130.json','aaa98096a558dfbb2e92f6ec6054d53a348459a54da148aafbe9874bf20888cb']
  }
};
const pairKey=keys=>keys.toSorted().join('|');
function dates(row) {
  return BigInt(row.start)<BigInt(row.end);
}

function normalizedMaps(inventory) {
  const {history}=prepareReleaseHistory(inventory);
  assert.equal(history.syntheticOnly,false);
  const metadata=new Map(inventory.metadata.map(m=>[m.matchId,m]));
  return history.maps.filter(m=>m.isPro===true).map(m=>{
    const {leagueId:league,radiantProviderTeamId:radiant,direProviderTeamId:dire}=metadata.get(m.matchId);
    return {id:m.matchId,league,series:m.seriesKey,start:m.startedAtUs,end:m.completedAtUs,
      radiant,dire,radiantWon:m.teamAWon,
      keys:[m.teamA,m.teamB].map(side=>side.map(p=>p.accountId).sort().join('/')),
      sha256:m.payloadSha256};
  });
}

export function mergeArchives(archives) {
  const byId=Map.groupBy(archives.flatMap(({source,maps})=>maps.map(({sha256,...map})=>({map,source,sha256}))),r=>r.map.id);
  const matches=[],conflicts=[];
  for (const [id,group] of byId) {
    const map=group[0].map;
    const variants=[...Map.groupBy(group,r=>JSON.stringify(r.map)).values()];
    if (variants.length!==1) {
      conflicts.push({id,variants:variants.map(v=>({map:v[0].map,sources:v.map(r=>r.source)}))});
      continue;
    }
    if (dates(map)) matches.push({...map,sources:group.map(({source,sha256})=>({source,sha256}))});
  }
  return {matches,conflicts};
}

export function auditCoverage(targets,matches,excluded) {
  const allowed=matches.filter(m=>typeof m.league==='string' && /^[1-9]\d*$/.test(m.league) && !excluded.includes(m.league));
  const byPair=Map.groupBy(allowed,m=>pairKey(m.keys));
  return targets.map(t=>{
    const earlier=m=>BigInt(m.end)<BigInt(t.cutoff) && m.series!=='opendota:'+t.id;
    const prior=(byPair.get(pairKey(t.keys))??[]).filter(earlier);
    return {id:t.id,league:t.league,cutoff:t.cutoff,earlierProMaps:allowed.filter(earlier).length,
      candidates:prior.toSorted((a,b)=>a.id.localeCompare(b.id,'en')).map(m=>({
        id:m.id,league:m.league,series:m.series,start:m.start,end:m.end,sources:m.sources
      }))};
  });
}

export async function evaluate() {
  const [targetReport,confirmed]=await Promise.all([pinned(...inputs.targets),pinned(...inputs.confirmed)]);
  const known=new Set(confirmed.rows.map(r=>r.target.id));
  const targets=targetReport.rows.filter(t=>!known.has(t.id));
  assert.deepEqual([known.size,targets.length],[2,139]);
  const archives=[];
  for (const [source,pin] of Object.entries(inputs.archives)) {
    const inventory=await pinned(...pin);
    archives.push({source,inventoryMaps:inventory.metadata.length,maps:normalizedMaps(inventory)});
  }
  const {matches,conflicts}=mergeArchives(archives);
  const allRows=auditCoverage(targetReport.rows,matches,targetReport.excludedEditions);
  for (const knownRow of confirmed.rows) {
    const control=allRows.find(row=>row.id===knownRow.target.id);
    assert(knownRow.series.maps.every(id=>control.candidates.some(m=>m.id===id)),'missing verified control map');
  }
  const rows=allRows.filter(r=>!known.has(r.id));
  const findings=rows.flatMap(r=>r.candidates.map(candidate=>({...candidate,target:r.id})));
  const leagues=Object.fromEntries([...Map.groupBy(findings,r=>r.league)].map(([league,items])=>[league,{
    maps:[...new Set(items.map(m=>m.id))].sort(),targets:[...new Set(items.map(m=>m.target))].sort()
  }]));
  const available=matches.filter(m=>m.league && !targetReport.excludedEditions.includes(m.league));
  const newest=targetReport.rows.reduce((max,t)=>BigInt(t.cutoff)>max?BigInt(t.cutoff):max,0n);
  return {format:'bo3-early-archive-coverage-v1',registration:'5d2548a',purpose:'development_only',
    independent:false,deployable:false,availability:targetReport.availability,inputs,
    excludedEditions:targetReport.excludedEditions,
    archives:archives.map(({source,inventoryMaps,maps})=>({source,inventoryMaps,verifiedProMaps:maps.length})),
    summary:{targets:rows.length,uniqueMaps:matches.length,conflictingMaps:conflicts.length,
      beforeLastTarget:available.filter(m=>BigInt(m.end)<newest).length,
      targetsWithCandidates:rows.filter(r=>r.candidates.length).length,
      uniqueCandidateMaps:new Set(findings.map(m=>m.id)).size,
      candidateLeagues:Object.keys(leagues).length},
    leagues,conflicts,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const report=await evaluate(),body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify({archives:report.archives,summary:report.summary,leagues:report.leagues}));
}
