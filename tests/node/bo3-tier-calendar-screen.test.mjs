import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectNativeGroups,screenPriorScope} from '../../tools/research/screen-bo3-tier-calendar.mjs';

test('a calendar tier correction removes played series and their potential from the same panel',()=>{
  const got=screenPriorScope({combinedPlayed:240,combinedMaximum:76,minimumSeries:100,editions:[
    {leagueId:'1',name:'A',finishedBo3:25,possible:4},{leagueId:'2',name:'B',finishedBo3:14,possible:1}
  ]},[{leagueId:'1',tier:2,source:'reference'},{leagueId:'2',tier:2,source:'reference'}]);
  assert.deepEqual(got.initial,{played:240,maximum:76});
  assert.equal(got.remainingPriorPanel.played,201);
  assert.equal(got.remainingPriorPanel.maximum,71);
  assert.equal(got.remainingPriorPanel.shortfallAtLeast,29);
  assert.equal(got.remainingPriorPanel.requiredAtEightyPercent,161);
  assert.equal(got.remainingPriorPanel.allRemainingEditionsCertifiedTierOne,false);
});

test('native observations do not make a denominator or convert a meeting ID into a native-series hit',()=>{
  const cutoff=Date.parse('2026-11-23T12:42:00Z')/1000;
  const m=(match_id,series_id,distance,duration=100,series_type=1)=>({leagueid:'8',match_id,series_id,start_time:cutoff-distance,duration,series_type});
  const maps=[m('101','1',400),m('102','1',200),m('102','1',200),m('103','2',400),m('104','2',100),
    m('105','3',400),m('106','3',200),m('107','0',200),m('108','4',200),m('109','4',200,100,2)];
  const index={openDotaLeagueId:'8',start:'2026-11-22',end:'2026-11-24'};
  const registry={mapIds:new Set(['105']),openDotaSeriesIds:new Set(['2']),pandaScoreMeetingIds:new Set(['1'])};
  const got=inspectNativeGroups(maps,index,registry);
  assert.equal(got.observedBo3Groups,4);
  assert.equal(got.withTwoOrThreeCompletedMapsBeforeCutoff,2);
  assert.equal(got.unresolvedOrOutsideCutoff,2);
  assert.equal(got.bo3MapsWithoutSeriesId,1);
  assert.equal(got.mapOrSeriesHitGroups,2);
  assert.equal(got.completeLookingGroupsWithoutDirectHit,1);
  assert.equal(got.fullDenominator,null);
  assert.equal(got.meetingIdCoverage,null);
  assert.throws(()=>inspectNativeGroups([...maps,{...maps[0],duration:10}],index,registry),/INCONSISTENT_NATIVE_METADATA/);
});
