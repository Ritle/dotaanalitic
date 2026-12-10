import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {readPcInventories} from './reconcile-dl30-pc-inventories.mjs';
import {privateSwissInventory} from './register-dl30-swiss.mjs';

const slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132];
const swissDays = [
  '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07',
];
const numericId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const pairKey = teams => [...teams].sort().join('/');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (left, right) => left.length === right.length && left.every(id => right.includes(id));

export function hasTenFinalHeroes(rows) {
  return rows.length === 10 && same(slots, rows.map(row => row.player_slot)) &&
    rows.every(row => Number.isSafeInteger(row.hero_id) && row.hero_id > 0) &&
    new Set(rows.map(row => row.hero_id)).size === 10;
}

export function screenExposure({seriesId, mapIds, meetingId}, excluded) {
  const hits = {nativeMaps: mapIds.filter(id => excluded.mapIds.has(id)),
    openDotaSeries: excluded.openDotaSeriesIds.has(seriesId),
    pandaScoreMeeting: meetingId !== null && excluded.pandaScoreMeetingIds.has(meetingId)};
  return {hits, status: hits.nativeMaps.length || hits.openDotaSeries || hits.pandaScoreMeeting
    ? 'excluded_whole_series' : meetingId === null ? 'unresolved_pandascore_binding' : 'no_known_overlap'};
}

export function auditUnboundMeetings(scheduledIds, boundIds, exclusionIds) {
  const bound = new Set(boundIds);
  const unbound = [...scheduledIds].filter(id => !bound.has(id));
  return {count: unbound.length, excludedIds: unbound.filter(id => exclusionIds.has(id)).sort()};
}

export function buildScreen({rows, scheduled, prior, teamByPandaId, excluded, clocks}) {
  const roster = Object.values(teamByPandaId);
  assert(roster.length === 24 && new Set(roster).size === 24 && roster.every(numericId));
  const matches = [];
  for (const [mapId, items] of Map.groupBy(rows, row => row.map_id)) {
    const first = items[0];
    assert(numericId(mapId) && numericId(first.series_id) && first.series_type === 1 &&
      Number.isSafeInteger(first.start_time), 'native_swiss_map_metadata_required');
    const teams = [first.radiant_team, first.dire_team];
    assert(teams.every(id => roster.includes(id)) && teams[0] !== teams[1], 'unverified_swiss_teams');
    assert(items.every(row => ['series_id', 'series_type', 'start_time', 'radiant_team', 'dire_team']
      .every(field => row[field] === first[field])), 'inconsistent_map_metadata');
    const at = new Date(first.start_time * 1000).toISOString();
    assert(swissDays.includes(at.slice(0, 10)), 'non_swiss_day_observed_in_projection');
    matches.push({mapId, seriesId: first.series_id, at, teams, tenFinalHeroes: hasTenFinalHeroes(items)});
  }
  const nativeSeries = [];
  for (const [seriesId, maps] of Map.groupBy(matches, map => map.seriesId)) {
    maps.sort((a, b) => a.at.localeCompare(b.at));
    const day = maps[0].at.slice(0, 10);
    const teamKey = pairKey(maps[0].teams);
    assert([2, 3].includes(maps.length) && maps.every(map => pairKey(map.teams) === teamKey &&
      map.at.startsWith(day)) && new Set(maps.map(map => map.at)).size === maps.length,
    'incomplete_or_conflicting_native_series');
    nativeSeries.push({seriesId, day, teamKey, teams: maps[0].teams, maps});
  }
  const rounds = swissDays.map((day, index) => {
    const series = nativeSeries.filter(row => row.day === day);
    const teams = series.flatMap(row => row.teams);
    assert(series.length === 12 && teams.length === roster.length && new Set(teams).size === roster.length &&
      same(teams, roster), 'native_round_not_complete_against_published_slots');
    return {roundByUtcDay: index + 1, day, series: series.length, maps: series.reduce((n, r) => n + r.maps.length, 0)};
  });
  assert(scheduled.size === 72 && nativeSeries.length === 72, 'unexpected_swiss_stage_size');
  const byRoundPair = new Map();
  if (clocks) {
    assert(clocks.length === scheduled.size && new Set(clocks.map(m => m.id)).size === clocks.length,
      'incomplete_stage_clocks');
    for (const meeting of clocks) {
      const old = scheduled.get(meeting.id);
      const teams = meeting.teams.map(id => teamByPandaId[id]);
      assert(old && !old.conflict && teams.length === 2 && teams.every(numericId) && teams[0] !== teams[1],
        'invalid_stage_meeting');
      const key = pairKey(teams);
      assert(!old.pair || old.pair === key, 'archived_opponents_changed');
      assert(typeof meeting.beginAt === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(meeting.beginAt) &&
        Number.isFinite(Date.parse(meeting.beginAt)), 'missing_meeting_clock');
      const day = new Date(meeting.beginAt).toISOString().slice(0, 10);
      const roundPair = day+'/'+key;
      assert(swissDays.includes(day) && !byRoundPair.has(roundPair), 'ambiguous_round_pair');
      byRoundPair.set(roundPair, meeting);
    }
  }
  const archive = new Map(prior.map(row => [row.openDotaSeriesId, row]));
  assert(archive.size === prior.length, 'duplicate_prior_cross_binding');
  const ledger = [];
  for (const series of nativeSeries) {
    const pinned = archive.get(series.seriesId);
    const mapIds = series.maps.map(map => map.mapId);
    const pair = {source: null, meetingId: null};
    if (pinned) {
      assert(same(mapIds, pinned.mapIds), 'prior_native_membership_conflict');
      const observed = scheduled.get(pinned.meeting);
      assert(observed?.pair === series.teamKey && !observed.conflict, 'prior_panda_pair_conflict');
      pair.source = 'prior_valve_opendota_pandascore_crosscheck';
      pair.meetingId = pinned.meeting;
    } else {
      const candidates = [...scheduled].filter(([, entry]) => entry.pair === series.teamKey);
      if (candidates.length === 1 && !candidates[0][1].conflict &&
          nativeSeries.filter(other => other.teamKey === series.teamKey).length === 1) {
        pair.source = 'unique_schedule_team_pair';
        pair.meetingId = candidates[0][0];
      }
    }
    let clock;
    if (clocks) {
      clock = byRoundPair.get(series.day+'/'+series.teamKey);
      assert(clock && (!pair.meetingId || pair.meetingId === clock.id), 'stage_clock_binding_conflict');
      pair.source ??= 'same_stage_utc_round_and_opponents';
      pair.meetingId = clock.id;
    }
    const overlap = screenExposure({seriesId: series.seriesId, mapIds, meetingId: pair.meetingId}, excluded);
    if (pinned?.status === 'excluded_whole_series')
      assert.equal(overlap.status, 'excluded_whole_series', 'excluded_prior_series_missing_from_fresh_union');
    ledger.push({day: series.day, openDotaSeriesId: series.seriesId, pandaScoreMeetingId: pair.meetingId,
      pandaScoreBinding: pair.source, maps: series.maps.map(({mapId, tenFinalHeroes}) => ({mapId, tenFinalHeroes})),
      ...(clock && {pandaScoreBeginAt: clock.beginAt, firstNativeMapAt: series.maps[0].at,
        firstMapMinusMeetingSeconds: (Date.parse(series.maps[0].at)-Date.parse(clock.beginAt))/1000}),
      exposure: overlap});
  }
  const bound = ledger.filter(row => row.pandaScoreMeetingId);
  assert(new Set(bound.map(row => row.pandaScoreMeetingId)).size === bound.length &&
    bound.filter(row => row.pandaScoreBinding === 'prior_valve_opendota_pandascore_crosscheck').length === archive.size,
  'crosswalk_not_one_to_one');
  const tally = (select = () => true) => {
    const selected = ledger.filter(select);
    return {series: selected.length, maps: selected.flatMap(row => row.maps).length,
      mapsWithTenFinalHeroes: selected.flatMap(row => row.maps).filter(map => map.tenFinalHeroes).length};
  };
  const complete = tally();
  const knownExcluded = tally(row => row.exposure.status === 'excluded_whole_series');
  const noKnownOverlap = tally(row => row.exposure.status === 'no_known_overlap');
  const unboundPandaScoreMeetings = auditUnboundMeetings(scheduled.keys(),
    bound.map(row => row.pandaScoreMeetingId), excluded.pandaScoreMeetingIds);
  return {rounds, complete, knownExcluded, noKnownOverlap,
    unresolvedWithoutKnownOverlap: tally(row => row.exposure.status === 'unresolved_pandascore_binding'),
    pandaScoreSeriesBound: bound.length, unboundPandaScoreMeetings,
    maximumRemaining: {series: complete.series - knownExcluded.series, maps: complete.maps - knownExcluded.maps},
    minimumMapsAt80Percent: Math.ceil(4 * complete.maps / 5), ledger};
}

async function localIds(dbUrl, mapIds) {
  const c = new pg.Client({connectionString: dbUrl.href, options: '-c default_transaction_read_only=on -c statement_timeout=15000'});
  try {
    await c.connect();
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows: current} = await c.query(`SELECT DISTINCT matches.id::text AS map
      FROM matches WHERE matches.id=ANY($1::bigint[])
      UNION SELECT DISTINCT canonical_match_id::text FROM provider_ingest_receipts
      WHERE canonical_match_id=ANY($1::bigint[])`, [mapIds]);
    const {rows: schedule} = await c.query(`SELECT m->>'providerMatchId' AS meeting,
      ARRAY(SELECT q->>'providerTeamId' FROM jsonb_array_elements(m->'opponents') q ORDER BY q->>'providerTeamId') teams
      FROM forecast_schedule_observations_v2 CROSS JOIN LATERAL
        jsonb_array_elements(snapshot_text::jsonb->'data') m
      WHERE m#>>'{tournament,providerTournamentId}'='22545' AND m#>>'{eventSeries,providerEventSeriesId}'='11243'
      AND m->>'seriesBestOf'='3' AND source_fetched_at<'2026-12-09T00:00:00Z'::timestamptz`);
    const {rows: [receipt]} = await c.query('SELECT count(*)::int AS count FROM dl30_swiss_receipts');
    await c.query('COMMIT');
    return {importedMapIds: current.map(row => row.map), schedule, swissReceipts: receipt.count, checkedAt: new Date().toISOString()};
  } finally { await c.end(); }
}

async function document(path, pin) {
  const bytes = await readFile(path);
  const digest = sha(bytes);
  if (pin) assert.equal(digest, pin, 'frozen_input_changed: '+path);
  return {data: JSON.parse(bytes), sha256: digest};
}

async function run([input, output, clockPath, ...extra]) {
  assert(!extra.length);
  assert(input && output, 'usage: dl30-swiss-h2-retrospective-screen.mjs PROJECTION REPORT [TEAM_CLOCKS]');
  const root = '../..';
  const historical = `${root}/.tools/pc2-h2-dl30-metadata-inputs-20261205.json`;
  const historicalScreen = `${root}/.tools/pc2-h2-dl30-metadata-screen-20261205.json`;
  const reconciliation = `${root}/.tools/pc2-h2-cross-pc-exclusions-20261205/comparison.json`;
  const privatePath = `${root}/.tools/pc2-h2-private-exclusions-registry-readback-20261205-r2/pc2-h2-private-exclusions-20261205-r2.json`;
  const privatePin = '534d0dd5d1941637bb2a9e5db1703f34728b5b29fb0ef00a0f6c08661dbde46d';
  const [cap, archive, mapping, refs, teamIds, exclusions] = await Promise.all([
    document(input), document(historical),
    document(historicalScreen,'a02bdb4591784dec109f5a9dbf7655229200fd815526b12a8fa79e480ed4f715'),
    document(reconciliation), document('docs/evidence/dl30-stage-team-ids.json'), readFile(privatePath, 'utf8'),
  ]);
  assert.equal(cap.data.format, 'dl30-h2-outcome-free-slot-observations-v1');
  assert(cap.data.rows.every(row => Object.keys(row).sort().join(',') ===
    'dire_team,hero_id,map_id,player_slot,radiant_team,series_id,series_type,start_time'), 'outcomes_not_permitted');
  assert.equal(teamIds.data.stage, '22545');
  assert.equal(teamIds.data.league, '20635');
  assert.equal(archive.data.sources[1].sha256, mapping.data.sources.pandascore.sha256);
  const dbUrl = new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(dbUrl.hostname) && dbUrl.pathname === '/dota_analytics_current');
  const mapIds = [...new Set(cap.data.rows.map(row => row.map_id))];
  assert(mapIds.every(numericId));
  const {pc1, pc2} = refs.data.refs;
  assert(pc1.file.startsWith('.tools/') && pc2.file.startsWith('.tools/'));
  const [union, local] = await Promise.all([
    readPcInventories(`${root}/${pc1.file}`,pc1.sha256,`${root}/${pc2.file}`,pc2.sha256,
      {connectionString: process.env.RESEARCH_DATABASE_URL, publish: false,
        privateInventory: privateSwissInventory(exclusions, privatePin)}),
    localIds(dbUrl, mapIds),
  ]);
  const excluded = Object.fromEntries(Object.entries(union.inventory).map(([k, v]) => [k, new Set(v)]));
  for (const mapId of local.importedMapIds) excluded.mapIds.add(mapId);
  const scheduled = new Map();
  const addPair = (meeting, teams) => {
    assert(numericId(meeting));
    const known = teams.map(id => teamIds.data.teams[id]).filter(Boolean);
    const key = known.length === 2 && known[0] !== known[1] ? pairKey(known) : null;
    const current = scheduled.get(meeting);
    if (!current) scheduled.set(meeting, {pair: key});
    else if (!current.pair) current.pair = key;
    else if (key && key !== current.pair) current.conflict = true;
  };
  for (const row of archive.data.sources[1].data) {
    assert(String(row.tournament_id) === '22545' && String(row.serie_id) === '11243' && row.number_of_games === 3);
    addPair(String(row.id), row.opponents.map(team => String(team.opponent.id)));
  }
  assert.equal(scheduled.size, 72);
  for (const row of local.schedule) {
    assert(scheduled.has(row.meeting), 'unmatched_swiss_schedule_row');
    addPair(row.meeting, row.teams);
  }
  const clockDoc = clockPath ? await document(clockPath) : null;
  if (clockDoc) {
    const {format, stage, source, meetings} = clockDoc.data;
    assert(format === 'dl30-swiss-team-clocks-v1' && stage === '22545' && source.provider === 'pandascore' &&
      source.endpoint === '/tournaments/22545/matches?sort=id&per_page=100&page=1' &&
      /^[0-9a-f]{64}$/.test(source.payloadSha256) && Array.isArray(meetings) &&
      meetings.every(m => Object.keys(m).sort().join(',') === 'beginAt,id,teams'), 'invalid_clock_projection');
  }
  const result = buildScreen({rows: cap.data.rows, scheduled, prior: mapping.data.rows,
    teamByPandaId: teamIds.data.teams, excluded, clocks: clockDoc?.data.meetings});
  const report = {format: 'pc2-h2-dl30-swiss-retrospective-screen-v1', checkedAt: new Date().toISOString(), pc: 'ПК 2',
    scope: {nativeLeagueId: '20635', pandaScoreStageId: '22545', pandaScoreEditionId: '11243',
      stageInventory: 'native_coverage_consistent_with_72_published_slots', fullPandaScoreCrosswalk: result.pandaScoreSeriesBound === 72},
    sources: {nativeProjection: {sha256: cap.sha256, fetchedAt: cap.data.fetchedAt, rawResponseSha256: cap.data.rawResponseSha256},
      archivedScheduleProjectionSha256: archive.sha256, archivedCrosswalkSha256: mapping.sha256,
      ...(clockDoc && {clockProjectionSha256: clockDoc.sha256, clockSource: clockDoc.data.source}),
      teamCrosswalkSha256: teamIds.sha256, pc1ArchiveCapturedAt: union.report.reviews.local.capturedAt,
      pc2ArchiveCapturedAt: union.report.reviews.peer.capturedAt,
      privateExclusionsSha256: privatePin, exclusionUnionSha256: union.report.unionSha256,
      sharedRegistry: union.report.sharedRegistry,
      local: {observedAt: local.checkedAt, importedTargetMaps: local.importedMapIds,
        distinctScheduleObservations: new Set(local.schedule.map(row => row.meeting)).size, swissReceipts: local.swissReceipts}},
    ...result,
    targetOutcomesQueried: false, scoringPerformed: false, fullHistoryVerified: false,
    independenceEstablished: false, registrationPerformed: false, registryWrite: false, activationAllowed: false,
  };
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  const {ledger, sources, ...summary} = report;
  console.log(JSON.stringify({sha256: sha(bytes), ...summary},null,2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await run(process.argv.slice(2));
}
