import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {canonicalContextJson} from '../../packages/db/dist/temporal.js';
import {createV1FeatureBuilder,V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {beforeFinal} from './bo5-blast6-elo.mjs';
import {evidenceMicros,replayRolling} from './bo3-rolling-core.mjs';
import {qualifierHistory,verifyQualifierRows} from './bo5-dl28-coverage.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';

const pins={
  control:['.tools/bo5-unified-23.json','c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61'],
  audit:['.tools/s3-09-bo5-incomplete-audit.json','d7b4f2f172f726ca62704f064171bef106af586645540eea07246be666706121'],
  blast:['.tools/s3-09-bo5-blast6-final.json','571c4e754cd1297a8e5dae9bb4bb71a2d55107903be6e01f221c97258b38b4b0'],
  accounts:['.tools/bo5-dl28q-accounts.gz','01d1894124a19757d45f68c8c06be20085b52b47f7c68acc0786c25f252efa1f']
};
const key=id=>'opendota:'+id;
const hash=o=>sha(canonicalContextJson(o));
const favorite=p=>p===0.5?'tie':p>0.5?'A':'B';
const qualificationLeagues=new Set(['19089','19090','19245','19246','19247','19248','19699']);

export function checkTargets(targets) {
  const mapIds=targets.flatMap(r=>r.mapIds), fragments=targets.flatMap(r=>r.fragments);
  assert.equal(new Set(targets.map(r=>r.id)).size,targets.length,'duplicate meeting');
  assert.equal(new Set(mapIds).size,mapIds.length,'duplicate official map');
  assert.equal(new Set(fragments).size,fragments.length,'a fragment is assigned to multiple meetings');
  for(const t of targets) {
    assert(t.mapIds.length>=3 && t.mapIds.length<=5 && t.mapIds[0]===t.firstMap);
    assert(t.fragments.includes(t.sourceSeries) && t.teamAId!==t.teamBId && typeof t.teamAWon==='boolean');
  }
}

function claimRecovered(row,opening,identity) {
  const first=row.maps[0];
  assert(row.status==='verified_maps_and_score' && first.id===row.firstMap);
  assert(row.coverage.tenAccounts && row.coverage.verifiedAccounts===10);
  assert(opening.id===first.id && opening.series===first.providerSeries && opening.league===row.league);
  assert.equal(String(BigInt(opening.start_time)*1000000n),String(evidenceMicros(first.startedAt)));
  assert.deepEqual(opening.players.map(([slot])=>slot),[0,1,2,3,4,128,129,130,131,132]);
  const bindings=opening.players.map(([,accountId])=>identity(accountId));
  assert(bindings.every(b=>b && /^[1-9]\d*$/.test(b.playerId)) && new Set(bindings.map(b=>b.playerId)).size===10);
  return {id:row.id,edition:row.edition,league:row.league,firstMap:first.id,start:first.startedAt,
    mapIds:row.maps.map(m=>m.id),fragments:row.series,sourceSeries:opening.series,
    teamAId:opening.radiant,teamBId:opening.dire,teamAWon:row.score[opening.radiant]===3,
    teamA:bindings.slice(0,5),teamB:bindings.slice(5)};
}

export function summarize(rows) {
  const ready=rows.filter(r=>r.probability!==null);
  const observations=ready.map(r=>({probability:r.probability,teamAWon:r.teamAWon}));
  return {targets:rows.length,ready:ready.length,elo:forecastMetrics(observations),
    neutral:forecastMetrics(observations.map(r=>({...r,probability:0.5})))};
}

export async function prepareReconciled() {
  const [control,audit,blast]=await Promise.all([pins.control,pins.audit,pins.blast].map(p=>pinned(...p)));
  assert.equal(control.recipe,'fixed_player_mean_Elo_then_constant_independent_map_probability_series_transform');
  const {inventory,archive,gate,outcomes}=Object.fromEntries(await Promise.all(
    ['inventory','archive','gate','outcomes'].map(async k=>[k,await pinned(...control.pins[k])])));
  const receipt=await pinned(...audit.inputs.receipt);
  const receiptIds=audit.rows.flatMap(r=>r.ids).sort();
  const source=new Map(verifyPage(receipt,sourceQuery('outcomes',receiptIds)).map(r=>[r.id,r]));
  const {history}=prepareReleaseHistory(inventory);
  const maps=new Map(history.maps.map(m=>[m.matchId,m]));
  const canonical=new Map(inventory.source.candidates.map(m=>[m.matchId,m]));
  const archiveById=new Map(archive.local.filter(r=>r.fullSeries && r.firstMapFiveEach).map(r=>[r.seriesId,r]));
  assert.equal(archiveById.size,23);
  const reserved=new Set([...archiveById.values()].flatMap(r=>r.mapIds));
  assert.equal(reserved.size,control.excludedTargetMaps);

  const old=control.finals.map(ref=>{
    const row=archiveById.get(ref.id), first=maps.get(ref.firstMap), local=canonical.get(ref.firstMap);
    assert(row.exposed && row.fullSeries && row.earliestObservedMap===ref.firstMap);
    assert(first.seriesKey===key(ref.id) && first.startedAtUs===String(evidenceMicros(ref.start)));
    assert(local.radiantTeamId===ref.teamAId || local.direTeamId===ref.teamAId);
    const natural=local.radiantTeamId===ref.teamAId;
    assert.equal(natural?local.direTeamId:local.radiantTeamId,ref.teamBId);
    return {id:ref.id,edition:ref.edition,league:ref.league,firstMap:ref.firstMap,start:ref.start,mapIds:row.mapIds,
      fragments:[ref.id],sourceSeries:ref.id,teamAId:ref.teamAId,teamBId:ref.teamBId,teamAWon:ref.teamAWon,
      teamA:natural?first.teamA:first.teamB,teamB:natural?first.teamB:first.teamA,
      lineupSource:'verified-map-receipt:'+first.outcomeReceiptId,selectedAtUs:first.fetchedAtUs};
  });
  const getIdentity=resolveRoster(inventory.source.identities);
  const nNew=audit.rows.filter(r=>r.status==='verified_maps_and_score' && !r.split);
  assert.equal(nNew.length,9);
  const newcomers=nNew.map(r=>({...claimRecovered(r,source.get(r.firstMap),getIdentity),
    lineupSource:'opendota-explorer-sha256:'+receipt.sha256,selectedAtUs:String(evidenceMicros(receipt.fetchedAt))}));
  const split=audit.rows.find(r=>r.split), dl=old.find(r=>r.id==='954249');
  const rejoined=claimRecovered(split,source.get(split.firstMap),getIdentity);
  assert(dl && rejoined.firstMap===dl.firstMap && rejoined.start===dl.start);
  const local=canonical.get(dl.firstMap), natural=local.radiantTeamId===dl.teamAId;
  assert.deepEqual(natural?rejoined.teamA:rejoined.teamB,dl.teamA);
  assert.deepEqual(natural?rejoined.teamB:rejoined.teamA,dl.teamB);
  assert.equal(natural?rejoined.teamAWon:!rejoined.teamAWon,dl.teamAWon);
  dl.mapIds=rejoined.mapIds;
  dl.fragments=rejoined.fragments;

  const first=maps.get(blast.maps[0].id);
  assert.equal(first.payloadSha256,blast.maps[0].receiptSha256);
  assert.equal(first.startedAtUs,String(evidenceMicros(blast.start)));
  assert.deepEqual([blast.maps[0].dire,blast.maps[0].radiant],['2163','36']);
  const blastTarget={id:'1064947',edition:'BLAST SLAM VI',league:blast.league,firstMap:first.matchId,start:blast.start,
    mapIds:blast.maps.map(m=>m.id),fragments:blast.providerFragments,sourceSeries:blast.maps[0].providerSeries,
    teamAId:'2163',teamBId:'36',teamAWon:blast.score['2163']===3,teamA:first.teamB,teamB:first.teamA,
    lineupSource:'verified-map-receipt:'+first.outcomeReceiptId,selectedAtUs:first.fetchedAtUs};
  const targets=[...old,...newcomers,blastTarget].sort((a,b)=>a.start.localeCompare(b.start)||a.id.localeCompare(b.id));
  assert.equal(targets.length,33);
  checkTargets(targets);
  const held=audit.rows.filter(r=>r.status!=='verified_maps_and_score');
  assert.equal(held.length,1);
  const excludedIds=new Set([...reserved,...targets.flatMap(t=>t.mapIds),...audit.resumedFinal.excludedLobbies,
    blast.excludedLobby.id,...held.flatMap(r=>r.ids)]);
  const excludedSeries=new Set([...targets.flatMap(t=>t.fragments),...held.flatMap(r=>r.series),'954442','954815'].map(key));
  const extra=await qualifierHistory(verifyQualifierRows(gate,outcomes),inventory,...pins.accounts,excludedIds);
  assert.equal(extra.revision,control.previewRevision);
  assert.deepEqual([...extra.heldSeries],control.blockedSeries);

  return {control,inventory,history,targets,extra,excludedIds,excludedSeries,audit};
}

export function reportReconciled(prepared,groups=[],observeForTarget) {
  const {control,inventory,history,targets,extra,excludedIds,excludedSeries,audit}=prepared;
  const byOld=new Map(control.finals.map(r=>[r.id,r]));
  const rows=targets.map(t=>{
    const cutoff=evidenceMicros(t.start);
    const allowed=m=>beforeFinal(m,cutoff,excludedIds,excludedSeries);
    const {sourceFingerprint,maps,...metadata}=history;
    const snapshotAtUs=BigInt(t.selectedAtUs)>BigInt(metadata.snapshotAtUs)?t.selectedAtUs:metadata.snapshotAtUs;
    const body={...metadata,snapshotAtUs,maps:maps.filter(allowed)};
    const scenario={schemaVersion:1,cutoffAtUs:String(cutoff),targetMatchId:t.firstMap,teamA:t.teamA,teamB:t.teamB,
      lineup:{basis:'actual_lineup_reconstructed',source:t.lineupSource,selectedAtUs:t.selectedAtUs,
        revision:hash({firstMapId:t.firstMap,teamA:t.teamA,teamB:t.teamB,identityRevision:history.identityRevision})}};
    const base=createV1FeatureBuilder({...body,sourceFingerprint:hash(body)})(scenario);
    const used=new Set(base.history.usedMatchIds);
    const additions=groups.filter(g=>BigInt(g.latestCompletionUs)<cutoff && g.maps.every(allowed));
    const additional=[...extra.maps.filter(allowed),...additions.flatMap(g=>g.maps)];
    const background=body.maps.filter(m=>used.has(m.matchId));
    assert.equal(background.length,used.size);
    const target={...t,seriesKey:key(t.sourceSeries),cutoffAtUs:String(cutoff)};
    const replay=replayRolling([...background,...additional],[],target,base.reasons,'per_map',observeForTarget?.(target));
    const probability=replay.difference===null?null:seriesCandidateProbability(eloLink(replay.difference),5);
    const previous=byOld.get(t.id);
    if(previous) assert.equal(previous.teamAWon,t.teamAWon);
    return {id:t.id,league:t.league,edition:t.edition,firstMap:t.firstMap,start:t.start,teamAId:t.teamAId,teamBId:t.teamBId,
      teamAWon:t.teamAWon,mapIds:t.mapIds,fragments:t.fragments,minimum:replay.minimumPlayerMaps,reasons:replay.reasons,
      priorMapIds:base.history.usedMatchIds,addedMapIds:additional.map(m=>m.matchId),probability,
      originalProbability:previous?.researchSeriesProbability??null,old:previous!==undefined};
  });
  const common=rows.filter(r=>r.old && r.originalProbability!==null && r.probability!==null);
  const shared={n:common.length,before:summarize(common.map(r=>({...r,probability:r.originalProbability}))),
    after:summarize(common),changedFavorites:common.filter(r=>favorite(r.probability)!==favorite(r.originalProbability)).map(r=>r.id)};
  return {format:'bo5-reconciled-replay-v1',purpose:'development_only',registration:'02a1038',deployable:false,independent:false,
    recipe:control.recipe,minimumRequired:V1_FEATURE_POLICY.minCompletedProMapsPerPlayer,
    availability:'event_time_assumed',lineupBasis:'actual_first_map',warmup:inventory.source.request.fromAt,
    inputs:{...pins,receipt:audit.inputs.receipt,...Object.fromEntries(['inventory','archive','gate','outcomes'].map(k=>[k,control.pins[k]]))},
    excludedIds:[...excludedIds].sort(),excludedSeries:[...excludedSeries].sort(),summary:summarize(rows),
    mainEvents:summarize(rows.filter(r=>!qualificationLeagues.has(r.league))),
    qualifiers:summarize(rows.filter(r=>qualificationLeagues.has(r.league))),
    additional:summarize(rows.filter(r=>!r.old)),shared,rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(reportReconciled(await prepareReconciled()),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
