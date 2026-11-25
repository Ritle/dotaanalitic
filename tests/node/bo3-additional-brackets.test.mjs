import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewEdition} from '../../tools/research/review-bo3-additional-brackets.mjs';

const time = seconds => new Date(seconds * 1000).toISOString();
function fixture() {
  const games = [1,2].map(i => ({position:i,status:'finished',forfeit:false,
    beginAt:time(i*100),endAt:time(i*100+60),nativeId:null}));
  const meeting = {id:1,stage:5,format:3,status:'finished',forfeit:false,beginAt:time(99),endAt:time(261),games};
  const rows = games.map(g => ({leagueid:7, match_id:String(g.position),series_id:'33',series_type:1,
    start_time:String(g.position*100+5),duration:50}));
  const source = {name:'Synthetic',edition:'2',leagueId:'7',stages:{total:1,rows:[{id:5,name:'Group'}]},
    meetings:{total:1,rows:[meeting]}};
  const policy = {edition:'2',leagueId:'7',stages:[5],priorScoreScopeUnknown:false};
  const inventory = {pandaScoreMeetingIds:[],mapIds:[],openDotaSeriesIds:[]};
  const frozen = {leagueId:'7',candidateSeriesIds:['33']};
  const run = () => reviewEdition(source,policy,rows,frozen,inventory);
  return {source,meeting,games,policy,rows,inventory,frozen,run};
}

test('preserves the played BO3 denominator while separating technical, canceled and BO5 matches', () => {
  const x = fixture();
  const tech = structuredClone(x.meeting);
  tech.id = 4;
  tech.games[0].forfeit = true;
  x.source.meetings.rows.push({...x.meeting,id:2,format:5}, {...x.meeting,id:3,status:'canceled'},tech);
  x.source.meetings.total = 4;
  const result = x.run();
  assert.equal(result.finishedBo3,2);
  assert.deepEqual(result.counts,{requires_identity_evidence:1,technical:1});
  assert.equal(result.stages[0].canceled,1);
  assert.equal(result.stages[0].otherFormat,1);
});
test('one exposed map or meeting excludes a whole series and an unknown prior score page holds the edition', () => {
  const x = fixture();
  x.inventory.mapIds.push('2');
  assert.equal(x.run().counts.previously_seen,1);
  x.inventory.mapIds = [];
  x.inventory.pandaScoreMeetingIds.push('1');
  assert.equal(x.run().seenMeetingIds,1);
  assert.equal(x.run().counts.previously_seen,1);
  x.inventory.pandaScoreMeetingIds = [];
  x.policy.priorScoreScopeUnknown = true;
  assert.equal(x.run().counts.prior_score_scope_unknown,1);
  x.frozen.candidateSeriesIds = [];
  assert.equal(x.run().counts.outside_frozen_candidates,1);
});
test('refuses a partial, ambiguous, reordered or conflicting cross-provider link', () => {
  const a = fixture();
  a.rows.pop();
  assert.equal(a.run().counts.time_unresolved,1);
  const b = fixture();
  b.rows.push(...b.rows.map(r => ({...r,match_id:'9'+r.match_id,series_id:'44'})));
  assert.equal(b.run().counts.time_unresolved,1);
  const c = fixture();
  c.games.reverse().forEach((g,i) => { g.position = i+1; });
  assert.equal(c.run().counts.game_metadata_unverified,1);
  const d = fixture();
  d.games[0].nativeId = '999';
  assert.equal(d.run().counts.time_unresolved,1);
});
test('two meetings cannot claim the same series even if both have a unique time match', () => {
  const x = fixture();
  x.source.meetings.rows.push({...x.meeting,id:5});
  x.source.meetings.total++;
  assert.equal(x.run().counts.time_unresolved,2);
});
test('a known PandaScore meeting stays excluded when OpenDota has no map rows', () => {
  const x = fixture();
  x.inventory.pandaScoreMeetingIds = ['1'];
  x.rows.length = 0;
  assert.equal(x.run().counts.previously_seen,1);
});
test('rejects truncated pages, duplicate identifiers and unlisted stages', () => {
  const a = fixture();
  a.source.meetings.total++;
  assert.throws(a.run,/Incomplete/);
  const b = fixture();
  b.rows.push(b.rows[0]);
  assert.throws(b.run,/Duplicate/);
  const c = fixture();
  c.meeting.stage = 99;
  assert.throws(c.run,/Unknown stage/);
});
test('requires verified time before the fixed cutoff and an explicit technical status', () => {
  const x = fixture();
  x.meeting.endAt = '2026-11-23T12:42:00.000Z';
  assert.equal(x.run().finishedBo3,0);
  const y = fixture();
  y.games[0].forfeit = null;
  assert.equal(y.run().counts.game_metadata_unverified,1);
  y.games[0].forfeit = false;
  y.rows[0].duration = 0;
  assert.equal(y.run().counts.time_unresolved,1);
});
