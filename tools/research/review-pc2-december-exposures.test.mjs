import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from './exposure-ledger-core.mjs';
import {evidenceIds} from './review-pc2-december-exposures.mjs';

const fetchedAt = '2026-12-08T20:38:00Z';
const empty = {mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};

test('completed Valve nodes contribute only unique maps with evidenced winners',() => {
  const match = {match_id:'101',winning_team_id:21,duration:900};
  const node = {is_completed:true,series_id:500,team_id_1:21,team_id_2:22,matches:[match,match,
    {...match,match_id:'102',winning_team_id:99},{...match,match_id:'103',duration:0}]};
  const body = JSON.stringify({info:{league_id:20635},series_infos:[{series_id:501,match_ids:['999']}],
    node_groups:[{nodes:[],node_groups:[{nodes:[node,{...node,is_completed:false,matches:[{...match,match_id:'104'}]}],node_groups:[]}]}]});
  const source = {payloadSha256:sha(body),fetchedAt};
  assert.deepEqual(evidenceIds('valveBracket',{body,source}),{...empty,mapIds:['101']});
  assert.throws(() => evidenceIds('valveBracket',{body:body+' ',source}));
});

test('completed game clocks contribute only the PandaScore meeting ID',() => {
  const game = {begin:'2026-12-08T14:00:00Z',end:'2026-12-08T15:00:00Z',external:'999'};
  const rows = [game,{...game,end:null},{...game,end:'2026-12-09T15:00:00Z'}]
    .map((g,i) => ({edition:'11267',id:String(i+1),games:[g]}));
  assert.deepEqual(evidenceIds('eplStageA',{source:{provider:'pandascore',fetchedAt},rows}),{...empty,pandaScoreMeetingIds:['1']});
});

test('positive duration is post-game evidence even without a known series',() => {
  const row = {duration:60,league:'19944',series:'0',match:'1'};
  const data = {source:{provider:'opendota',fetchedAt},rows:[row,{...row,match:'2',series:'20'},
    {...row,match:'3',duration:0,series:'30'}]};
  assert.deepEqual(evidenceIds('eplDurations',data),{...empty,mapIds:['1','2'],openDotaSeriesIds:['20']});
});

test('schedule, frozen prediction and pending receipt alone contribute no exclusions',() => {
  assert.deepEqual(evidenceIds('schedule',{fetchedAt,rows:[{id:'100',stage:'1',scheduledAt:fetchedAt}]}),empty);
  assert.deepEqual(evidenceIds('forecast',{format:'private-dl30-playoff-bo3-v1',cutoffAtUs:String(Date.parse(fetchedAt)*1000),current:{id:'100'}}),empty);
  const receipts = [{fixtureId:'100',resultStatus:'awaiting_result'}];
  assert.deepEqual(evidenceIds('eplMonitor',{observedAt:fetchedAt,receipts}),empty);
  assert.throws(() => evidenceIds('eplMonitor',{observedAt:'2026-12-10T21:00:00Z',receipts}));
  assert.throws(() => evidenceIds('eplMonitor',{observedAt:fetchedAt,receipts,syntheticOnly:true}));
});
