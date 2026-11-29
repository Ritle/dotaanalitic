import assert from 'node:assert/strict';
import test from 'node:test';
import {chronological, completion} from '../../tools/research/bo5-temporal-bracket.mjs';

const day = n => new Date(Date.UTC(2026, 0, n)).toISOString();
const end = n => ({endedAt: day(n)});
const row = (series, group, n, stage = 'main') => ({series,group,stage,start:day(n),elo:0.48,upperWon:true});

test('only complete earlier editions can contribute, including all of their qualifiers', () => {
  const rows = [row('q','a',1,'qualifier'), row('final','a',6), row('equal','b',7),
    row('later','c',8,'qualifier'), row('open','d',2)];
  const clocks = {a:end(7), b:end(10), c:end(9), d:{endedAt:null}};
  const tested = chronological(rows, clocks);
  assert.deepEqual(tested.find(r => r.series === 'equal').training, []);
  const later = tested.find(r => r.series === 'later');
  assert.deepEqual(later.training,['q','final']);
  assert.deepEqual(later.stageTraining,['q']);
  const edited = chronological(rows.map(r => r.group === 'a' ? r : {...r, upperWon:false}), clocks);
  assert.deepEqual(edited.find(r => r.series === 'later').probabilities,later.probabilities);
  assert.throws(() => chronological([...rows, rows[0]],clocks));
});

test('stage without history keeps exact Elo even when pooled training is possible', () => {
  const [first, second] = chronological([row('1','a',1),row('2','b',3,'qualifier')], {a:end(2),b:end(4)});
  assert.equal(first.probabilities.pooled,first.elo);
  assert.deepEqual(second.stageTraining,[]);
  assert.equal(second.probabilities.byStage,second.elo);
  assert(second.probabilities.pooled > second.elo);
});

test('uses the verified last map of the resumed final and rejects later series or mismatched clocks', () => {
  const history = {id:'10',league:'20',fragments:['10','11'],mapIds:['30','31'],start:day(1)};
  const last = {series_id:11,series_type:2,start_time:Date.parse(day(3))/1000,match_ids:['31']};
  const valve = {info:{league_id:20}, series_infos:[last]};
  const map = {id:'31',externalLeague:'20',linkedProviderSeriesId:'11',isPro:true,startedAt:day(3),
    outcome:{status:'verified',matchId:'31',completedAt:day(4)}};
  assert.equal(completion(history,valve,map).endedAt,day(4));
  assert.throws(() => completion(history,{...valve,series_infos:[last,{...last,series_id:12,start_time:last.start_time+10}]},map));
  assert.throws(() => completion(history,valve,{...map,outcome:{...map.outcome,completedAt:day(2)}}));
  assert.throws(() => completion(history,valve,{...map,linkedProviderSeriesId:'10'}));
});
