import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './bo3-premier-details.mjs';
import {fitOffset, switches, tally} from './bo5-bracket-adjustment.mjs';

const inputs = {
  previous: ['.tools/s3-09-bo5-bracket-adjustment.json','24e16e56830702a554c1dd67725cbf53b2edb20e03a73c09b90a143366a3a21e'],
  history: ['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  corpus: ['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  routes: ['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  expanded: ['.tools/s3-09-bo5-expanded-brackets.json','4f8dcff38ba47f641f39850946eeef07cfecd75b5f1318b63b8ec264aa7a3112']
};

export function adjusted(elo, offset) {
  return offset === 0 ? elo : 1 / (1 + Math.exp(-(Math.log(elo) - Math.log1p(-elo) + offset)));
}

function finalMapClock(history, map) {
  const terminal = history.fragments.at(-1);
  const lastMap = history.mapIds.at(-1);
  assert.equal(map.id, lastMap);
  assert.equal(map.externalLeague, history.league);
  assert.equal(map.linkedProviderSeriesId, terminal);
  assert(map.isPro && map.outcome.status === 'verified' && map.outcome.matchId === lastMap);
  const endedAt = map.outcome.completedAt;
  assert(Date.parse(history.start) <= Date.parse(map.startedAt) && Date.parse(map.startedAt) < Date.parse(endedAt));
  return {series: history.id, terminal, lastMap, endedAt};
}

export function completion(history, valve, map) {
  const clock = finalMapClock(history, map);
  assert.equal(String(valve.info.league_id), history.league);
  const latestStart = Math.max(...valve.series_infos.map(series => series.start_time));
  const last = valve.series_infos.filter(series => series.start_time === latestStart);
  assert.equal(last.length, 1, 'ambiguous final series');
  assert.equal(String(last[0].series_id), clock.terminal, 'later Valve series exists');
  assert.equal(last[0].series_type, 2);
  assert.equal(String(last[0].match_ids.at(-1)), clock.lastMap);
  assert(Date.parse(history.start) <= latestStart * 1000 && latestStart * 1000 <= Date.parse(map.startedAt));
  return clock;
}

export function chronological(rows, clocks) {
  assert.equal(new Set(rows.map(row => row.series)).size, rows.length);
  for (const row of rows) {
    const end = clocks[row.group]?.endedAt;
    assert(Object.hasOwn(clocks, row.group) && Number.isFinite(Date.parse(row.start)));
    assert(!end || Date.parse(row.start) < Date.parse(end));
    assert(['main','qualifier'].includes(row.stage) && row.elo > 0 && row.elo < 1);
  }
  return rows.toSorted((a,b) => Date.parse(a.start) - Date.parse(b.start)).map(row => {
    const training = rows.filter(other => other.group !== row.group &&
      Date.parse(clocks[other.group]?.endedAt) < Date.parse(row.start));
    const sameStage = training.filter(other => other.stage === row.stage);
    const pooled = fitOffset(training);
    const byStage = fitOffset(sameStage);
    return {...row, training: training.map(other => other.series), stageTraining: sameStage.map(other => other.series),
      offsets: {pooled, byStage}, probabilities: {neutral: 0.5, elo: row.elo,
        pooled: adjusted(row.elo, pooled), byStage: adjusted(row.elo, byStage)}};
  });
}

async function run() {
  const [previous, history, corpus, routes, expanded] = await Promise.all(Object.values(inputs).map(pin => pinned(...pin)));
  const histories = new Map(history.rows.map(row => [row.id, row]));
  const maps = new Map(corpus.plans.flatMap(plan => plan.groups.flatMap(group => group.maps)).map(m => [m.id,m]));
  const rows = previous.rows.map(({series, league, group, edition, stage, probabilities, upperWon}) => {
    const record = histories.get(series);
    assert(record && record.league === league && record.edition === edition);
    return {series, league, group, edition, stage, start: record.start, elo: probabilities.elo, upperWon};
  });
  const clocks = {};
  for (const [group, members] of Map.groupBy(rows, row => row.group)) {
    const finals = members.filter(row => row.stage === 'main' && row.league === group);
    if (!finals.length) {
      clocks[group] = {endedAt: null, reason: 'no_verified_main_final'};
      continue;
    }
    assert.equal(finals.length, 1);
    const record = histories.get(finals[0].series);
    const pin = routes.sources[group]?.raw ?? expanded.sources[group];
    const valve = await pinned(...pin);
    clocks[group] = {...completion(record, valve, maps.get(record.mapIds.at(-1))), valve: pin};
    for (const member of members.filter(row => row.stage === 'qualifier')) {
      const qualifier = histories.get(member.series);
      const clock = finalMapClock(qualifier, maps.get(qualifier.mapIds.at(-1)));
      assert(Date.parse(clock.endedAt) < Date.parse(record.start), 'qualifier overlaps the main final');
    }
  }
  const tested = chronological(rows, clocks);
  return {format: 'bo5-temporal-bracket-v1', registration: '6ba5ccb', independent: false, deployable: false,
    availability: history.availability, lineupBasis: history.lineupBasis, inputs, penalty: previous.penalty, clocks,
    rows: tested, metrics: tally(tested), withPooledTraining: tally(tested.filter(row => row.training.length)),
    withStageTraining: tally(tested.filter(row => row.stageTraining.length)),
    byStage: Object.fromEntries(['main','qualifier'].map(stage => {
      const matches = tested.filter(row => row.stage === stage);
      return [stage, {all: tally(matches), trained: tally(matches.filter(row => row.stageTraining.length))}];
    })), switches: Object.fromEntries(['pooled','byStage'].map(method => [method,switches(tested, method)]))};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length, 'expected new output path');
  const bytes = JSON.stringify(await run(), null, 2) + '\n';
  await writeFile(output, bytes, {flag:'wx'});
  console.log(sha(bytes));
}
