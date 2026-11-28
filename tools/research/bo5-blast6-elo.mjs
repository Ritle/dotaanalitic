import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {buildSeriesFeatures} from './series-development-core.mjs';
import {evidenceMicros,replayRolling} from './bo3-rolling-core.mjs';
import {qualifierHistory,verifyQualifierRows} from './bo5-dl28-coverage.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const pins={
  final:['.tools/s3-09-bo5-blast6-final.json','571c4e754cd1297a8e5dae9bb4bb71a2d55107903be6e01f221c97258b38b4b0'],
  control:['.tools/bo5-unified-23.json','c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61'],
  accounts:['.tools/bo5-dl28q-accounts.gz','01d1894124a19757d45f68c8c06be20085b52b47f7c68acc0786c25f252efa1f']
};

export function beforeFinal(map,cutoff,excludedIds,excludedSeries) {
  return !excludedIds.has(map.matchId) && !excludedSeries.has(map.seriesKey) &&
    BigInt(map.startedAtUs)<cutoff && BigInt(map.completedAtUs)<cutoff;
}

async function run() {
  const [final,control]=await Promise.all([pins.final,pins.control].map(p=>pinned(...p)));
  const {inventory,archive,gate,outcomes}=Object.fromEntries(await Promise.all(
    ['inventory','archive','gate','outcomes'].map(async key=>[key,await pinned(...control.pins[key])])));
  assert.equal(final.format,'bo5-blast6-final-v1');
  assert.equal(control.recipe,'fixed_player_mean_Elo_then_constant_independent_map_probability_series_transform');
  assert.equal(pins.accounts[1],control.accountSourceSha256);
  const {history}=prepareReleaseHistory(inventory);
  const reserved=new Set(archive.local.filter(s=>s.fullSeries && s.firstMapFiveEach).flatMap(s=>s.mapIds));
  assert.equal(reserved.size,control.excludedTargetMaps);
  const mapIds=final.maps.map(m=>m.id);
  const excludedIds=new Set([...reserved,...mapIds,final.excludedLobby.id]);
  const excludedSeries=new Set(final.providerFragments.map(id=>'opendota:'+id));
  assert.equal(excludedIds.size-reserved.size,5);
  assert.equal(excludedSeries.size,2);
  const cutoff=evidenceMicros(final.start);
  const allowed=map=>beforeFinal(map,cutoff,excludedIds,excludedSeries);
  const first=history.maps.find(m=>m.matchId===mapIds[0]);
  assert(first && excludedSeries.has(first.seriesKey) && first.startedAtUs===String(cutoff));
  assert.equal(first.payloadSha256,final.maps[0].receiptSha256);
  const target={seriesKey:first.seriesKey,firstMapId:first.matchId,mapIds,cutoffAtUs:String(cutoff),
    lineupSource:'verified-map-receipt:'+first.outcomeReceiptId,selectedAtUs:first.fetchedAtUs,
    teamA:first.teamB,teamB:first.teamA};
  assert.deepEqual([final.maps[0].dire,final.maps[0].radiant],['2163','36']);
  for(const [side,team] of [[target.teamA,'2163'],[target.teamB,'36']]) {
    const actual=side.map(p=>[p.accountId,p.playerId]);
    const expected=final.lineups.filter(p=>p.team===team).map(p=>[p.account,p.playerId]);
    assert.deepEqual(actual,expected);
  }
  const {maps,...unfilteredHistory}=history;
  // Keep the first map for the builder's lineup binding, and no other target events.
  const backgroundInput={...unfilteredHistory,maps:maps.filter(m=>m===first || allowed(m))};
  const features=buildSeriesFeatures(backgroundInput,target,excludedIds);
  const used=new Set(features.history.usedMatchIds);
  const background=maps.filter(m=>used.has(m.matchId));
  assert(background.length===used.size && background.every(allowed));
  const base=replayRolling(background,[],target,features.reasons);
  assert.equal(base.difference,features.features?.eloDifference??null);
  assert.deepEqual(base.reasons,features.reasons);
  const qualifierRows=verifyQualifierRows(gate,outcomes);
  const additions=await qualifierHistory(qualifierRows,inventory,...pins.accounts,excludedIds);
  assert.equal(additions.revision,control.previewRevision);
  assert.deepEqual([...additions.heldSeries],control.blockedSeries);
  const earlier=additions.maps.filter(allowed);
  const combined=[...background,...earlier];
  assert.equal(new Set(combined.map(m=>m.matchId)).size,combined.length);
  const replay=replayRolling(combined,[],target,features.reasons);
  const players=[...features.teamA,...features.teamB].map(p=>{
    const team=target.teamA.some(v=>v.playerId===p.playerId)?'2163':'36';
    const name=final.lineups.find(v=>v.playerId===p.playerId).name;
    const maps=p.maps+earlier.filter(m=>[...m.teamA,...m.teamB].some(v=>v.playerId===p.playerId)).length;
    return {team,name,account:p.accountId,baselineMaps:p.maps,maps};
  });
  assert.equal(Math.min(...players.map(p=>p.maps)),replay.minimumPlayerMaps);
  const probability=r=>r.difference===null?null:seriesCandidateProbability(eloLink(r.difference),5);
  const estimate=probability(replay);
  const favorite=estimate===null || estimate===0.5?null:estimate>0.5?'2163':'36';
  // The score can label the frozen estimate only after all replay inputs are fixed.
  const winners=Object.entries(final.score).filter(([,wins])=>wins===3);
  assert.equal(winners.length,1);
  const winner=winners[0][0];
  return {format:'bo5-blast6-elo-v1',purpose:'development_only',registration:'3527517',independent:false,deployable:false,
    inputs:{...pins,...Object.fromEntries(['inventory','archive','gate','outcomes'].map(k=>[k,control.pins[k]]))},
    recipe:control.recipe,availability:'event_time_assumed',lineupBasis:'actual_first_map',
    firstMap:target.firstMapId,cutoff:final.start,excludedSeries:[...excludedSeries],excludedIds:[...excludedIds].sort(),
    priorMapIds:features.history.usedMatchIds,addedMapIds:earlier.map(m=>m.matchId),
    minimumRequired:V1_FEATURE_POLICY.minCompletedProMapsPerPlayer,
    base:{minimum:base.minimumPlayerMaps,eloDifference:base.difference,liquidProbability:probability(base),reasons:base.reasons},
    expanded:{minimum:replay.minimumPlayerMaps,eloDifference:replay.difference,liquidProbability:estimate,reasons:replay.reasons},
    players,favorite,winner,correct:favorite===null?null:favorite===winner};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
