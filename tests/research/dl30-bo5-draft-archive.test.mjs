import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkBo5,checkPicks} from '../../tools/research/dl30-bo5-draft-archive.mjs';
import {prepareUnrevealedCohort} from '../../tools/research/prepare-unrevealed-conditional-cohort.mjs';
import observed from '../../docs/evidence/s3-09-dl30-playoff-exposure.json' with {type:'json'};
import final from '../../apps/api/src/modules/live/dl30-bo5.json' with {type:'json'};
import receipts from '../../docs/evidence/s3-09-dl30-pc1-receipts.json' with {type:'json'};

const series='42';

test('Draft Lab permits an unseen BO5 while keeping the observed final outside new independent tests',()=>{
  const hash='e'.repeat(64),at='2026-12-19T10:00:00.000Z';
  const candidate={editionId:'11243',meetingId:'1847966',seriesId:final.series,firstStartedAt:final.maps[0].start,
    bestOf:5,mapIds:final.maps.map(m=>m.id),review:'unrevealed'};
  const request={format:'unrevealed-conditional-cohort-review-v1',mode:'draft_lab_h2',
    fromInclusive:'2026-12-09T00:00:00.000Z',untilExclusive:'2026-12-14T00:00:00.000Z',
    editionIds:['11243'],reviewedAt:at,metadataSha256:hash,candidateManifestSha256:hash,evaluationPolicySha256:hash};
  const draft=prepareUnrevealedCohort({...request,targets:[candidate]},[observed.inventory],at);
  assert.equal(draft.rows[0].decision,'excluded_whole_series');
  for(const n of [3,4,5]){
    const unseen={...candidate,meetingId:'80000001',seriesId:'80000002',
      mapIds:Array.from({length:n},(_,i)=>String(880000000000+i))};
    const allowed=prepareUnrevealedCohort({...request,targets:[unseen]},[observed.inventory],at);
    assert.equal(allowed.candidates,1);
    assert.equal(allowed.scoringAllowed,false);
    const extra={mapIds:[unseen.mapIds.at(-1)],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};
    assert.equal(prepareUnrevealedCohort({...request,targets:[unseen]},[observed.inventory,extra],at).candidates,0);
  }
});
function fixture(winners) {
  return winners.map((team,i)=>({match_id:i+1,series_id:42,series_type:2,lobby_type:1,leagueid:1,
    start_time:100+i*100,duration:80,radiant_team_id:i%2?2:1,dire_team_id:i%2?1:2,
    radiant_win:team===(i%2?2:1)}));
}
const run=(maps,history=[])=>checkBo5(maps,maps.map(m=>String(m.match_id)),series,history);
test('BO5 follows teams through side changes and stops at three wins',()=>{
  for(const wins of [[1,1,1],[2,1,1,1],[2,1,2,1,2]])run(fixture(wins));
  assert.throws(()=>run(fixture([2,1,2])),/unfinished/);
  assert.throws(()=>run(fixture([1,1,1,2])),/after_deciding/);
  const games=fixture([1,2,2,2]);
  assert.throws(()=>run(games.toReversed()),/overlap/);
  assert.throws(()=>run([...games,games[0]]),/incomplete/);
  for(const change of [{series_type:1},{series_id:43},{dire_team_id:9},{lobby_type:0}])
    assert.throws(()=>run([{...games[0],...change},...games.slice(1)]));
});

test('history excludes the final, unfinished matches and equality at the first start',()=>{
  const prior={isPro:true,matchId:'10',seriesKey:'["opendota","41"]',completedAtUs:'99999999'};
  const games=fixture([1,1,1]);
  run(games,[prior]);
  for(const delta of [{isPro:false},{matchId:'1'},{seriesKey:'["opendota","42"]'},{completedAtUs:'100000000'}])
    assert.throws(()=>run(games,[{...prior,...delta}]),/unsafe_history/);
});

test('final picks are compared by slot even when player order changes',()=>{
  const players=Array.from({length:10},(_,i)=>({player_slot:i<5?i:i+123,account_id:i+1,hero_id:i+1}));
  const picks_bans=players.map((p,i)=>({order:i,team:i<5?0:1,is_pick:true,hero_id:p.hero_id}));
  const m={...fixture([1])[0],players:players.toReversed(),picks_bans};
  assert.equal(checkPicks(m).length,10);
  const bad=structuredClone(m);
  bad.picks_bans[0].team=1;
  assert.throws(()=>checkPicks(bad));
  assert.throws(()=>checkPicks({...m,players:players.slice(1)}));
  assert.throws(()=>checkPicks({...m,picks_bans:[...picks_bans,picks_bans[0]]}));
});

test('published historical view is exactly the five context maps, outside all 17 registered targets',()=>{
  assert.deepEqual(final.maps.map(m=>m.id),receipts.contextOnly);
  const targets=receipts.results.filter(r=>r.h2==='enrolled_for_h2').flatMap(r=>r.maps.map(m=>m.id));
  assert.equal(targets.length,17);
  assert(final.maps.every(m=>!targets.includes(m.id) && m.h2InputsReady));
  assert.equal(final.scoringAllowed,false);
  assert.equal(final.independentTest,false);
  assert.equal(final.maps.flatMap(m=>m.sides.flatMap(s=>s.picks)).length,50);
  assert(!JSON.stringify(final).match(/accountId|playerId|probability|winner/i));
});
