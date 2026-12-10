import assert from 'node:assert/strict';
import test from 'node:test';
import {auditUnboundMeetings, buildScreen, hasTenFinalHeroes, screenExposure} from
  '../../tools/research/dl30-swiss-h2-retrospective-screen.mjs';

const slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132];
const heroes = () => slots.map((player_slot, i) => ({player_slot, hero_id: i + 1}));
const empty = () => ({mapIds: new Set(), openDotaSeriesIds: new Set(), pandaScoreMeetingIds: new Set()});

test('requires ten different heroes in exactly the ten native slots', () => {
  assert.equal(hasTenFinalHeroes(heroes()), true);
  assert.equal(hasTenFinalHeroes(heroes().slice(1)), false);
  assert.equal(hasTenFinalHeroes([...heroes(), heroes()[0]]), false);
  assert.equal(hasTenFinalHeroes(heroes().map((row, i) => i ? row : {...row, player_slot: 128})), false);
  assert.equal(hasTenFinalHeroes(heroes().map((row, i) => i ? row : {...row, hero_id: 10})), false);
  assert.equal(hasTenFinalHeroes(heroes().map((row, i) => i ? row : {...row, hero_id: null})), false);
});

test('exposure of one map excludes the whole series without merging provider ID namespaces', () => {
  const series = {seriesId: '23', mapIds: ['25','28'], meetingId: '41'};
  const excluded = empty();
  excluded.mapIds.add('23');
  excluded.openDotaSeriesIds.add('41');
  excluded.pandaScoreMeetingIds.add('25');
  assert.equal(screenExposure(series, excluded).status, 'no_known_overlap');
  assert.equal(screenExposure({...series, meetingId: null}, excluded).status, 'unresolved_pandascore_binding');
  excluded.mapIds.add('28');
  const result = screenExposure({...series, meetingId: null}, excluded);
  assert.equal(result.status, 'excluded_whole_series');
  assert.deepEqual(result.hits.nativeMaps, ['28']);
  excluded.pandaScoreMeetingIds.add('41');
  assert.equal(screenExposure(series, excluded).hits.pandaScoreMeeting, true);
});

test('checks PandaScore exclusions even for schedule IDs not bound to native series', () => {
  const excluded = new Set(['500','501','600']);
  assert.deepEqual(auditUnboundMeetings(['500','501','502'], ['500'], excluded),
    {count: 2, excludedIds: ['501']});
});

function fixture() {
  const teams = Array.from({length: 24}, (_, i) => String(i + 100));
  const teamByPandaId = Object.fromEntries(teams.map((id, i) => [String(i + 300), id]));
  const scheduled = new Map(), rows = [];
  let arranged = teams;
  for (let day = 0; day < 6; day++) {
    for (let slot = 0; slot < 12; slot++) {
      const pair = [arranged[slot], arranged[23 - slot]];
      const i = day * 12 + slot;
      scheduled.set(String(2000 + i), {pair: [...pair].sort().join('/')});
      for (let map = 0; map < 2; map++) {
        rows.push(...heroes().map(row => ({...row, map_id: String(4000 + i * 2 + map),
          series_id: String(6000 + i), series_type: 1, radiant_team: pair[0], dire_team: pair[1],
          start_time: Date.UTC(2026, 11, 2 + day, 9 + Math.floor(slot / 4), map * 10) / 1000})));
      }
    }
    arranged = [arranged[0], arranged.at(-1), ...arranged.slice(1,-1)];
  }
  return {rows, scheduled, prior: [], teamByPandaId, excluded: empty()};
}

test('counts all 72 series and keeps excluded and unbound maps in the denominator', () => {
  const x = fixture();
  x.excluded.mapIds.add('4000');
  x.scheduled.set('2001', {pair: null});
  x.excluded.pandaScoreMeetingIds.add('2001');
  x.rows.find(row => row.map_id === '4003').hero_id = 0;
  const result = buildScreen(x);
  assert.deepEqual(result.complete, {series: 72, maps: 144, mapsWithTenFinalHeroes: 143});
  assert.deepEqual(result.knownExcluded, {series: 1, maps: 2, mapsWithTenFinalHeroes: 2});
  assert.deepEqual(result.unresolvedWithoutKnownOverlap, {series: 1, maps: 2, mapsWithTenFinalHeroes: 1});
  assert.deepEqual(result.unboundPandaScoreMeetings, {count: 1, excludedIds: ['2001']});
  assert.equal(result.minimumMapsAt80Percent, 116);
  assert.equal(result.pandaScoreSeriesBound, 71);
});

test('refuses to pass coverage when a round or series is incomplete', () => {
  const x = fixture();
  assert.throws(() => buildScreen({...x, rows: x.rows.filter(row => row.series_id !== '6000')}),
    /native_round_not_complete/);
  assert.throws(() => buildScreen({...x, rows: x.rows.filter(row => row.map_id !== '4000')}),
    /incomplete_or_conflicting_native_series/);
});
