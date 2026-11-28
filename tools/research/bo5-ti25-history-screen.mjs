import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const pins = {
  path: ['.tools/bo5-path-review.json', '8432e24243354dca244e2d8dbd14d536cc235b1e9bfebb2ee6e03a6d4b6d1be7'],
  registry: ['.tools/bo5-ti25-registry.json', '423b3247168601f78d30a24f6236590a536487c43055df8693702728fdca7af7'],
  priorReview: ['.tools/series-bo3-pc2-r13-verified.json', '7aa011f37fbb3f0c527b1f88f7f9a143aab2569c95b4bc0d292b37c86c6e03c0'],
  schedule: ['.tools/bo5-path-sources.json', 'bc7b8e3b3b0f78514f96297b4190258eece00baa8a745b891bba80ed3e9445ac'],
  clocks: ['.tools/bo3-historical-map-metadata-20261123.json', '81f6f8aca278bb35f94aaa6185f13a578edad500a0e6f3581b1da4af77c36bb0'],
  control: ['.tools/bo5-ti25-control.json', 'c4383ddb0e0d16aa2be7c56e8d81ec705c81e6a3da0eec84e72728a35aa4a7d1']
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function read([file, expected]) {
  const bytes = readFileSync(file);
  assert.equal(sha(bytes), expected, file);
  return JSON.parse(bytes);
}

// A negative ID screen is preliminary. It does not authorize reading new outcomes.
export function overlaps(row, series, mapIds, seriesIds) {
  assert(series && series.id === row.seriesId && series.maps.includes(row.matchId), 'unbound series member');
  const reasons = [];
  if (mapIds.has(row.matchId)) reasons.push('REGISTERED_MAP');
  if (seriesIds.has(series.id)) reasons.push('REGISTERED_SERIES');
  if (series.maps.some(id => id !== row.matchId && mapIds.has(id))) reasons.push('REGISTERED_SIBLING');
  return reasons;
}

export function verifiedClock(row, clock, leagueId, cutoffAtUs) {
  assert(clock && String(clock.leagueid) === leagueId && clock.match_id === row.matchId && clock.series_id === row.seriesId);
  const start = Number(clock.start_time), duration = clock.duration;
  assert(Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(duration) && duration > 0);
  assert(BigInt(start + duration) * 1000000n < BigInt(cutoffAtUs), 'prior map must finish before series');
  return {startedAt: new Date(start * 1000).toISOString(), completedAt: new Date((start + duration) * 1000).toISOString()};
}

function review() {
  const path = read(pins.path), registry = read(pins.registry), schedule = read(pins.schedule);
  const clocks = read(pins.clocks), control = read(pins.control);
  assert(registry.revisions.length > 0 && path.datasetFingerprint === control.full.datasetFingerprint);
  const mapIds = new Set(registry.inventory.mapIds), seriesIds = new Set(registry.inventory.openDotaSeriesIds);
  const meetings = path.meetings.map(meeting => {
    const league = schedule.find(row => row.leagueId === meeting.leagueId);
    const rows = meeting.maps.filter(row => row.status === 'absent').map(row => ({
      matchId:row.matchId, seriesId:row.seriesId,
      reasons:overlaps(row, league.series.find(s => s.id === row.seriesId), mapIds, seriesIds)
    }));
    return {leagueId:meeting.leagueId, seriesId:meeting.seriesId, cutoffAtUs:meeting.cutoffAtUs, rows};
  });
  const target = meetings.find(m => m.leagueId === '18324' && m.seriesId === '1010717');
  assert.equal(target.rows.length, 37);
  assert.equal(new Set(target.rows.map(r => r.matchId)).size, target.rows.length);
  // On a different snapshot a positive admission requires a separate recovery and scoring run.
  assert(target.rows.every(row => row.reasons.length > 0), 'eligible recovery work remains');
  const prior = read(pins.priorReview);
  const priorMaps = new Set(prior.mapIds), priorSeries = new Set(prior.seriesKeys);
  assert(Date.parse(prior.capturedAt) < Date.parse(registry.observedAt));
  for (const row of target.rows) {
    const matching = clocks.rows.filter(c => c.match_id === row.matchId);
    assert.equal(matching.length, 1);
    Object.assign(row, verifiedClock(row, matching[0], target.leagueId, target.cutoffAtUs));
    row.inPriorReview = priorMaps.has(row.matchId) && priorSeries.has(JSON.stringify(['opendota',row.seriesId]));
  }
  const original = control.full.details.find(row => row.id === target.seriesId);
  const inventory = read(control.expandedFile);
  const first = inventory.source.candidates.find(m => m.matchId === original.firstMap);
  const meta = inventory.metadata.find(m => m.matchId === original.firstMap);
  assert(first && meta.leagueId === target.leagueId && first.startedAtUs === target.cutoffAtUs);
  const byTeam = new Map([[first.radiantTeamId, meta.radiantProviderTeamId], [first.direTeamId, meta.direProviderTeamId]]);
  const a = byTeam.get(original.teamAId), b = byTeam.get(original.teamBId);
  assert.deepEqual([a,b].sort(), ['8261500','9247354']);
  assert(original.status === 'ready' && Number.isFinite(original.seriesProbability));
  const diagnostic = {seriesId:target.seriesId, earlierMapsUsed:original.earlierMapsUsed,
    teamA:a, teamB:b, teamAWinProbability:original.seriesProbability, teamBWinProbability:1-original.seriesProbability};
  return {format:'bo5-ti25-history-screen-v1', purpose:'development_only', deployable:false, inputs:pins,
    observedAt:registry.observedAt, revisions:registry.revisions, priorReviewAt:prior.capturedAt, target, addedMaps:0, control:diagnostic,
    recoveryEffect:null, remainingIdScreen:meetings.filter(m => m !== target && m.rows.length)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length);
  const bytes = JSON.stringify(review(), null, 2) + '\n';
  writeFileSync(output, bytes, {flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes)}));
}
