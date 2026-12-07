import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {reconcileSchedule} from '../../tools/research/reconcile-blast-2025-schedules.mjs';

const source = new URL('../../docs/evidence/s3-09-pc2-blast-ii-iii-schedules.json', import.meta.url);
const {editions} = JSON.parse(readFileSync(source));
const cutoff = '2026-01-01T00:00:00Z';

function fixture() {
  const edition = structuredClone(editions[0]);
  const maps = edition.rows.filter(r => r.format === 3).flatMap((r,i) =>
    [r.mapId, String(100 + i)].map((match_id,j) => ({
      leagueid:edition.openDotaLeagueId, series_type:1, match_id, series_id:String(i+1),
      start_time:Date.parse(r.date) / 1000 + j * 3600, duration:1800
    })));
  const inventory = {mapIds:['100'],openDotaSeriesIds:['2']};
  return {edition,maps,inventory};
}

test('joins by organizer map ID and records direct hits in distinct ID spaces', () => {
  const {edition,maps,inventory} = fixture();
  const result = reconcileSchedule(edition, maps.reverse(), inventory, cutoff);
  assert.deepEqual([result.listed,result.playedBo3,result.directlyExposed],[29,8,2]);
});

test('requires every distinct slot and an unambiguous in-edition native map', () => {
  const {edition,maps,inventory} = fixture();
  assert.throws(() => reconcileSchedule(edition,[...maps,maps[0]],inventory,cutoff), /one native map/);
  edition.rows.pop();
  assert.throws(() => reconcileSchedule(edition,maps,inventory,cutoff), /Incomplete/);
});

test('withholds a series ending exactly at the cutoff', () => {
  const {edition,maps,inventory} = fixture();
  const end = new Date((maps[1].start_time + maps[1].duration)*1000).toISOString();
  assert.throws(() => reconcileSchedule(edition,maps,inventory,end), /before cutoff/);
});
