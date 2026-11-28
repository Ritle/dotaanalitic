import assert from 'node:assert/strict';
import test from 'node:test';
import {overlaps, verifiedClock} from '../../tools/research/bo5-ti25-history-screen.mjs';

const row = {matchId:'10', seriesId:'4'};
const series = {id:'4', maps:['10','11']};

test('checks map, series, and other maps of the same series separately', () => {
  assert.deepEqual(overlaps(row, series, new Set(['11']), new Set()), ['REGISTERED_SIBLING']);
  assert.deepEqual(overlaps(row, series, new Set(['10']), new Set(['4'])), ['REGISTERED_MAP','REGISTERED_SERIES']);
  assert.deepEqual(overlaps(row, series, new Set(['12']), new Set()), []);
  assert.throws(() => overlaps(row, {id:'7',maps:['10']}, new Set(), new Set()));
  assert.throws(() => overlaps(row, {id:'4',maps:['11']}, new Set(), new Set()));
});

test('time evidence binds to map, series and league and requires strictly earlier completion', () => {
  const clock = {match_id:'10', series_id:'4', leagueid:5, start_time:'100', duration:25};
  assert.equal(verifiedClock(row, clock, '5', '125000001').completedAt, '1970-01-01T00:02:05.000Z');
  assert.throws(() => verifiedClock(row, clock, '5', '125000000'));
  for (const patch of [{leagueid:6}, {series_id:'5'}, {match_id:'11'}, {duration:0}, {start_time:null}]) {
    assert.throws(() => verifiedClock(row, {...clock,...patch}, '5', '126000000'));
  }
});
