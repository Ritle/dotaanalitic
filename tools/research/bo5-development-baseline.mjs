import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {auditSeriesCorpus} from './series-corpus-core.mjs';
import {buildSeriesDevelopmentDataset} from './series-development-core.mjs';
import {evaluateDevelopment} from './series-development-evaluation.mjs';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';

const inputs={
  archive:['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  inventory:['.tools/s309-development-inventory-r1.json','ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'],
  policy:['tools/research/series-validation-policy.json','2c3e6dbabac4301329c022af637050d3dff1ada81a662ce41dc4272d1a57edaa']
};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function load([path,sha]) {
  const bytes=readFileSync(path);
  assert.equal(digest(bytes),sha,path);
  return JSON.parse(bytes);
}

// The Valve inventory binds membership; the canonical audit derives the terminal score from
// individually verified pro map outcomes, accounting for team-side changes within a meeting.
export function member(edition,audit,group) {
  assert(edition.fullSeries && edition.firstMapFiveEach && edition.exposed && edition.terminal && edition.completeInventory);
  assert(edition.seriesId===group.providerSeriesId && edition.nativeSeriesId===edition.seriesId &&
    audit.providerSeriesId===edition.seriesId && audit.bestOf===5 && group.bestOf===5 && audit.terminalObserved);
  assert(edition.mapIds.length>=3 && edition.mapIds.length<=5 && new Set(edition.mapIds).size===edition.mapIds.length);
  for (const ids of [edition.nativeMapIds,group.mapIds,group.maps.map(m=>m.id),audit.mapIds])
    assert.deepEqual([...ids].sort(),[...edition.mapIds].sort(),'archive_map_membership_mismatch');
  const ordered=[...group.maps].sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
  assert.equal(ordered[0].id,edition.earliestObservedMap);
  assert.equal(ordered[0].startedAt,audit.observedFirstMapAt);
  assert(ordered.every(m=>m.isPro===true && m.externalLeague===edition.leagueId && m.outcome.status==='verified'));
  return {providerSeriesId:edition.seriesId,bestOf:5,mapIds:edition.mapIds,
    seriesLabelReady:true,verifiedSeriesStartAt:audit.observedFirstMapAt,completedAt:ordered.at(-1).outcome.completedAt,
    winnerTeamId:audit.observedWinnerTeamId,source:{leagueId:edition.leagueId,seriesId:edition.nativeSeriesId}};
}

export function run() {
  const archive=load(inputs.archive),corpus=load(inputs.corpus),inventory=load(inputs.inventory),policy=load(inputs.policy);
  assert.equal(inventory.source.syntheticOnly,false);
  const editions=archive.local.filter(r=>r.fullSeries && r.firstMapFiveEach);
  assert.equal(editions.length,23);
  const originalLedger=load([corpus.exposure.path,corpus.exposure.sha256]).result.ledger;
  const replayedAudit=auditSeriesCorpus(corpus.plans,originalLedger);
  assert.deepEqual(replayedAudit,corpus.audit,'corpus_audit_replay');
  const audits=replayedAudit.rows;
  const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
  const rows=editions.map(e=>member(e,audits.find(a=>a.providerSeriesId===e.seriesId),groups.get(e.seriesId)));
  const excludedMaps=new Set(rows.flatMap(r=>r.mapIds));
  assert.equal(excludedMaps.size,rows.reduce((n,r)=>n+r.mapIds.length,0));
  const dataset=buildSeriesDevelopmentDataset(inventory,{format:'series-membership-audit-v1',rows},corpus,excludedMaps);
  const evaluation=evaluateDevelopment(dataset,policy.evaluation.bins).byFormat[5];
  const labels=new Map(dataset.labels.map(l=>[l.seriesKey,l]));
  const details=dataset.rows.map((row,i)=>{
    const id=row.seriesKey.slice('opendota:'.length),edition=editions.find(e=>e.seriesId===id);
    const target=rows.find(r=>r.providerSeriesId===id);
    const label=labels.get(row.seriesKey),result=row.result;
    if (result) assert(result.history.usedMatchIds.every(m=>!excludedMaps.has(m)));
    else assert.equal(row.status,'unavailable');
    const mapProbability=row.status==='ready'?eloLink(result.features.eloDifference):null;
    const diagnostics=dataset.diagnostics[i];
    assert.equal(diagnostics.seriesKey,row.seriesKey);
    return {id,edition:edition.name,leagueId:edition.leagueId,start:target.verifiedSeriesStartAt,firstMap:edition.earliestObservedMap,
      teamAId:label.teamAId,teamBId:label.teamBId,teamAWon:label.teamAWon,status:row.status,reasons:row.reasons,
      minimumEarlierMaps:result?.coverage.minimumPlayerMaps??null,playersMeetingMinimum:result?.coverage.playersMeetingMinimum??null,
      earlierMapsUsed:result?.history.usedMatchIds.length??null,featureFingerprint:result?.fingerprint??null,mapProbability,
      seriesProbability:mapProbability===null?null:seriesCandidateProbability(mapProbability,5),
      sameTenEachMap:diagnostics.maps.some(m=>m.sameTenAsFirst===false)?false:
        diagnostics.maps.every(m=>m.sameTenAsFirst===true)?true:null};
  });
  const codePaths=['tools/research/bo5-development-baseline.mjs','tools/research/series-corpus-core.mjs',
    'tools/research/series-development-core.mjs','tools/research/series-development-evaluation.mjs',
    'packages/db/dist/v1-data.js','packages/db/dist/v1-features.js','packages/db/dist/v1-release-inventory.js',
    'packages/prediction/dist/v1-features.js','packages/prediction/dist/v1-candidate.js',
    'packages/prediction/dist/series/candidate.js','packages/analytics/dist/forecast-metrics.js'];
  const codeSha256=Object.fromEntries(codePaths.map(path=>[path,digest(readFileSync(path,'utf8').replaceAll('\r\n','\n'))]));
  return {format:'bo5-development-baseline-v1',purpose:'development_only',independent:false,deployable:false,
    lineupBasis:'actual_lineup_reconstructed',historyAvailability:'event_time_assumed',
    inputs,originalLedger:corpus.exposure,codeSha256,featureDatasetFingerprint:dataset.fingerprint,
    identityRevision:dataset.identityRevision,historyRequest:inventory.source.request,recipe:policy.candidate.recipe,
    excludedTargetMaps:excludedMaps.size,inventory:dataset.summary,evaluation,details};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected new output file');
  const report=run(),bytes=JSON.stringify(report,null,2)+'\n';
  writeFileSync(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({sha256:digest(bytes),series:report.details.length,scored:report.evaluation.scored}));
}
