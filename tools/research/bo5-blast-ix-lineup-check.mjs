import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Steam32Schema} from '../../packages/contracts/dist/index.js';
import {completedObservation, createProviderRuntime, matchEventAt, parseSource} from '../../packages/ingestion/dist/index.js';
import {pinned, sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const matchId = '9110755125';
const clockSha = '3755cd1f102d989603e2346bfdf786371c14b91164ef4c7015095886da732f23';
const expectedSha = '25ec2e8e360b79e639f227eb5776ee8b3e79e59e4ce7e5abf5df4c7e164216de';
const sideBindings = [
  {side: 'radiant', firstSlot: 0, pandaTeamId: '137073', nativeTeamId: '9823272', name: 'Team Yandex'},
  {side: 'dire', firstSlot: 128, pandaTeamId: '1647', nativeTeamId: '2163', name: 'Team Liquid'},
];

const distinct = values => new Set(values).size === values.length;
const validAccount = id => Steam32Schema.safeParse(id).success;

export function compareFive(expected, actual, firstSlot) {
  assert(expected.length === 5 && expected.every(validAccount) && distinct(expected), 'invalid expected five');
  assert(actual.length === 5 && actual.every((player, index) => player.slot === firstSlot + index),
    'invalid actual slots');
  const known = actual.flatMap(({accountId}) => accountId === null ? [] : [accountId]);
  assert(known.every(validAccount) && distinct(known), 'invalid actual identities');
  const matched = expected.filter(accountId => known.includes(accountId));
  const expectedNotObserved = expected.filter(accountId => !known.includes(accountId));
  const unexpected = known.filter(accountId => !expected.includes(accountId));
  const unknownSlots = actual.filter(player => player.accountId === null).map(player => player.slot);
  const minimumAbsent = expectedNotObserved.length - unknownSlots.length;
  const status = unexpected.length ? 'different' : unknownSlots.length ? 'incomplete' : 'exact';
  return {status, actual, matched, expectedNotObserved, unexpected, unknownSlots, minimumAbsent};
}

async function capture() {
  const runtime = createProviderRuntime(process.env, 1);
  try {
    const observation = await runtime.client.getMatchSource(matchId);
    const {match, issues, source} = parseSource(observation, matchId);
    assert.deepEqual(issues, []);
    assert(match && typeof match.radiant_win === 'boolean' && completedObservation(match, source.fetchedAt),
      'completed map required');
    const sides = sideBindings.map(({side}) => ({
      side, nativeTeamId: match[side + '_team_id'], team: match[side + '_team'],
    }));
    const players = (match.players ?? []).map(player => ({
      slot: player.player_slot ?? null, accountId: player.account_id ?? null,
    })).sort((a, b) => a.slot - b.slot);
    return {format: 'bo5-first-map-participants-v1', source, matchId: match.match_id,
      nativeLeague: match.leagueid, nativeSeries: match.series_id, seriesType: match.series_type,
      lobbyType: match.lobby_type, startedAt: matchEventAt(match), duration: match.duration, sides, players};
  } finally {
    await runtime.close();
  }
}

function review(clock, expected, actual, actualSha) {
  assert(clock.status === 'verified' && clock.firstMap === matchId &&
    expected.matchId === clock.matchId && expected.stage === clock.stage &&
    expected.clockSha === clockSha && expected.firstMapAt === clock.firstMapAt &&
    expected.lineups.status === 'ready', 'clock and expected lineups must agree');
  assert(actual.format === 'bo5-first-map-participants-v1' && actual.source.provider === 'opendota' &&
    actual.source.endpoint === '/matches/' + clock.firstMap &&
    actual.matchId === clock.firstMap && actual.nativeSeries === clock.nativeSeries &&
    actual.nativeLeague === clock.nativeLeague && actual.startedAt === clock.firstMapAt &&
    actual.lobbyType === 1 && actual.seriesType === 2, 'wrong map or series');
  assert(Number.isSafeInteger(actual.duration) && actual.duration > 0 &&
    Date.parse(actual.startedAt) + actual.duration * 1000 <= Date.parse(actual.source.fetchedAt),
    'receipt must follow map completion');
  assert(actual.sides.length === 2 && distinct(actual.sides.map(side => side.side)) &&
    expected.lineups.teams.length === 2 && actual.players.length === 10, 'expected two fives');
  const actualAccounts = actual.players.flatMap(player => player.accountId === null ? [] : [player.accountId]);
  const expectedAccounts = expected.lineups.teams.flatMap(team => team.players.map(player => player.accountId));
  assert(distinct(actualAccounts) && distinct(expectedAccounts), 'duplicate account across sides');
  const teams = sideBindings.map(({side, firstSlot, pandaTeamId, nativeTeamId, name}) => {
    const observed = actual.sides.find(entry => entry.side === side);
    assert(observed?.nativeTeamId === nativeTeamId && observed.team?.team_id === nativeTeamId &&
      observed.team.name === name && clock.nativeTeams.includes(nativeTeamId) &&
      clock.teams.includes(pandaTeamId), 'team identity mismatch');
    const expectedTeam = expected.lineups.teams.find(team => team.teamId === pandaTeamId);
    assert(expectedTeam?.status === 'ready', 'expected lineup must be ready');
    const cutoff = evidenceMicros(clock.firstMapAt);
    assert(evidenceMicros(expected.lineups.roster.recorded) < cutoff &&
      expectedTeam.players.every(player => evidenceMicros(player.recorded) < cutoff), 'late lineup evidence');
    const observedFive = actual.players.filter(player => Number.isInteger(player.slot) &&
      player.slot >= firstSlot && player.slot < firstSlot + 5).sort((a, b) => a.slot - b.slot);
    return {side, pandaTeamId, nativeTeamId, name,
      ...compareFive(expectedTeam.players.map(player => player.accountId), observedFive, firstSlot)};
  });
  return {format: 'bo5-blast-ix-lineup-review-v1', clockSha, expectedSha, actualSha, matchId,
    firstMapAt: clock.firstMapAt, pairTiming: expected.pairTiming, teams};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, output, clock, expected, actual, actualSha, ...extra] = process.argv.slice(2);
  assert(output && !extra.length);
  let result;
  if (mode === 'capture') {
    assert(!clock && !expected && !actual && !actualSha);
    result = await capture();
  } else {
    assert(mode === 'review' && clock && expected && actual && /^[0-9a-f]{64}$/.test(actualSha ?? ''));
    const inputs = await Promise.all([pinned(clock, clockSha), pinned(expected, expectedSha), pinned(actual, actualSha)]);
    result = review(...inputs, actualSha);
  }
  const bytes = JSON.stringify(result, null, 2) + '\n';
  await writeFile(output, bytes, {flag: 'wx'});
  console.log(sha(bytes));
}
