import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {resolveIdentity} from '../../packages/db/dist/identity.js';
import {createV1FeatureBuilder, V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const localFile = /^\.tools\/[a-z0-9_-]+\.json$/i;
const steamAccount = /^[1-9][0-9]{0,9}$/;
const lineupSha = 'aea2251993e7cba44ea212d73250f29ec15af0d7fdb31ae9d2a7f2b76f8e1b81';

async function pinned(path, expected) {
  assert(localFile.test(path) && digest.test(expected), 'invalid evidence path or digest');
  const bytes = await readFile(path);
  assert.equal(sha(bytes), expected, 'evidence digest mismatch');
  return JSON.parse(bytes);
}

const [lineupPath, inventoryPath, inventorySha, output, ...extra] = process.argv.slice(2);
assert(lineupPath && inventoryPath && inventorySha && output && !extra.length && localFile.test(output),
  'usage: dl30-history-coverage LINEUPS INVENTORY INVENTORY_SHA256 OUTPUT');
const [lineup, input] = await Promise.all([pinned(lineupPath, lineupSha), pinned(inventoryPath, inventorySha)]);
assert.equal(lineup.format, 'dl30-team-readiness-summary-v1');
assert.equal(lineup.teams.length, 24);
assert.equal(new Set(lineup.teams.map(team => team.name)).size, 24);
const expectedPlayers = lineup.teams.flatMap(team => {
  assert.deepEqual(team.members.map(member => member.role), [1, 2, 3, 4, 5]);
  return team.members.map(member => ({team:team.name, ...member}));
});
for (const member of expectedPlayers) {
  assert(steamAccount.test(member.accountId) && BigInt(member.accountId) < 4294967295n);
}
assert.equal(new Set(expectedPlayers.map(member => member.accountId)).size, 120);

const {inventory, history, assessments} = prepareReleaseHistory(input);
const {request} = inventory.source;
assert.equal(history.syntheticOnly, false);
assert.equal(request.toAt, request.snapshotAt);
assert.equal(request.fromAt, '2024-01-01T00:00:00.000Z');
assert(request.snapshotAt >= lineup.checkedAt && request.snapshotAt < '2026-12-01T10:00:00.000Z',
  'expected a snapshot after the roster review and before the start bound of DreamLeague 30');
const cutoff = BigInt(history.snapshotAtUs);
const warmup = BigInt(history.warmupFromAtUs);
const preparedById = new Map(history.maps.map(map => [map.matchId, map]));
const assessmentsById = new Map(assessments.map(row => [row.matchId, row]));

// The same builder applies the temporal and same-account gates to its common
// history inventory. A coverage probe consumes its used map IDs only.
const usableProbeTeams = lineup.teams.map(team => team.members.map(({accountId}) => ({
  accountId, playerId:resolveIdentity(history.identities, accountId, null).playerId
}))).filter(team => team.every(player => player.playerId !== null));
assert(usableProbeTeams.length >= 2, 'insufficient verified accounts to run coverage probe');
const probe = createV1FeatureBuilder(history)({
  schemaVersion:1, cutoffAtUs:history.snapshotAtUs, targetMatchId:null,
  teamA:usableProbeTeams[0], teamB:usableProbeTeams[1],
  lineup:{basis:'expected',source:'dl30-history-coverage-probe',selectedAtUs:String(BigInt(Date.parse(lineup.checkedAt))*1000n),revision:lineupSha}
});
const usedIds = new Set(probe.history.usedMatchIds);
assert.equal(usedIds.size, probe.history.usedMatchIds.length);
const historyRejections = new Map(probe.history.excludedMaps.map(row => [row.matchId, row.reasons]));
const coverage = new Map(expectedPlayers.map(member => [member.accountId, {member, local:0, eligible:[], excluded:{}}]));
let completedLocalProMaps = 0;
for (const map of inventory.source.candidates) {
  const start = BigInt(map.startedAtUs);
  if (map.isPro !== true || map.endedAtUs === null || start < warmup || start >= cutoff ||
      BigInt(map.endedAtUs) <= start || BigInt(map.endedAtUs) >= cutoff) continue;
  completedLocalProMaps++;
  const localAccounts = new Set(map.players.map(member => member.sourceAccountId));
  const included = usedIds.has(map.matchId);
  const effective = preparedById.get(map.matchId);
  if (included) assert(effective && BigInt(effective.completedAtUs) < cutoff);
  const reasons = included ? [] : (historyRejections.get(map.matchId) ?? assessmentsById.get(map.matchId)?.reasons);
  assert(reasons && (included || reasons.length), 'unexplained local map rejection');
  for (const account of localAccounts) {
    const item = coverage.get(account);
    if (!item) continue;
    item.local++;
    if (included) item.eligible.push(map.matchId);
    else for (const reason of reasons) item.excluded[reason] = (item.excluded[reason] ?? 0) + 1;
  }
}
for (const member of [...probe.teamA, ...probe.teamB]) {
  assert.equal(coverage.get(member.accountId).eligible.length, member.maps);
}

const minimum = V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
const teams = lineup.teams.map(team => {
  const players = team.members.map(({name, role, accountId}) => {
    const {local, eligible, excluded} = coverage.get(accountId);
    return {name,role,accountId,localCompletedProMaps:local,eligibleMaps:eligible.length,
      mapsShort:Math.max(0,minimum-eligible.length),eligibleMapIds:eligible,exclusionReasons:excluded};
  });
  return {name:team.name,players,playersMeetingMinimum:players.filter(member => member.mapsShort === 0).length};
});
const players = teams.flatMap(team => team.players);
const report = {
  format:'dl30-local-history-coverage-v1', rosterSha256:lineupSha, inventorySha256:inventorySha,
  inventoryFingerprint:inventory.fingerprint, featurePolicyVersion:V1_FEATURE_POLICY.version,
  identityRevision:history.identityRevision, fromAt:request.fromAt, cutoffAt:request.snapshotAt,
  minimumProMapsPerPlayer:minimum, scope:'local_completed_pro_maps_only', purpose:'coverage_diagnostic',
  summary:{teams:teams.length,players:players.length,localInventoryMaps:inventory.source.candidates.length,
    localCompletedProMaps:completedLocalProMaps, eligibleHistoryMaps:usedIds.size,
    teamsMeetingMinimum:teams.filter(team => team.playersMeetingMinimum===5).length,
    playersMeetingMinimum:players.filter(member => member.mapsShort===0).length,
    playersWithoutLocalProMaps:players.filter(member => member.localCompletedProMaps===0).length,
    playersWithNoEligibleMaps:players.filter(member => member.eligibleMaps===0).length},
  teams
};
const body = JSON.stringify(report, null, 2) + '\n';
await writeFile(output, body, {flag:'wx'});
console.log(JSON.stringify({digest:sha(body), summary:report.summary}));
