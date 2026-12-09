import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {gunzipSync, gzipSync} from 'node:zlib';
import {prepareReleaseHistory} from '../../packages/db/dist/index.js';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {canonicalSides} from './bo3-canonical-elo-development.mjs';
import {pinned, sha} from './research-inputs.mjs';

const directory = '.tools/epl-monitor-preparation/';
const reviewSha = 'a14c488f39846352e5a86cd0d3f849b27d6157fc611a037b3c96727ebe02d234';
const shigetsu = '194979527';
const kur0patbI4 = '221532774';
const candidatePath = digest => directory + 'epl-bo3-history-candidate-' + digest + '.json.gz';
const timeUs = value => BigInt(Date.parse(value)) * 1000n;

async function loadInventory(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest, path);
  return JSON.parse(gunzipSync(bytes));
}

const review = await pinned(directory + 'shigetsu-premier-history-review-' + reviewSha + '.json', reviewSha);
assert.equal(review.format, 'shigetsu-premier-future-history-review-v1');
const [parent, inventory] = await Promise.all([
  loadInventory(candidatePath(review.baseSha), review.baseSha),
  loadInventory('docs/evidence/s3-09-bo3-premier-inventory.json.gz', review.archiveSha),
]);
assert.equal(parent.format, 'epl-bo3-history-candidate-v2');
assert.equal(parent.usage, 'future-window-preparation');
assert.equal(parent.maps.length, 1387);
const cutoff = timeUs(review.checkedAt);
assert(timeUs(parent.evidenceCutoff) < cutoff);
const {history: archive} = prepareReleaseHistory(inventory);
assert(BigInt(archive.snapshotAtUs) < cutoff);

const previous = verifiedLinks({evidence:parent.identities});
const origin = verifiedLinks({evidence:archive.identities});
const {identity} = review;
assert.equal(identity.account, shigetsu);
assert.equal(identity.occupiedBy, kur0patbI4);
assert.equal(previous.owners.get(kur0patbI4), identity.rosterPlayerId);
assert(!previous.owners.has(shigetsu));
assert.equal(origin.owners.get(shigetsu), identity.archivePlayerId);
assert(!parent.identities.some(proof => proof.playerId === identity.archivePlayerId ||
  proof.externalAccountId === shigetsu), 'Archive player ID or Steam32 is already in use');

const originalProofs = archive.identities.filter(proof => proof.externalAccountId === shigetsu);
assert.equal(originalProofs.length, 1);
const [proof] = originalProofs;
assert.equal(proof.status, 'verified');
assert.equal(proof.playerId, identity.archivePlayerId);
for (const date of [proof.eventAt, proof.knownAt, proof.fetchedAt]) {
  if (date !== null) assert(timeUs(date) < cutoff);
}
const archiveProof = {...proof, observationId:'archive:' + review.archiveSha + ':' + proof.observationId};
assert(!parent.identities.some(existing => existing.observationId === archiveProof.observationId));
const identities = [...parent.identities, archiveProof];
const {owners} = verifiedLinks({evidence:identities});
assert.equal(owners.size, previous.owners.size + 1);
for (const [account, playerId] of previous.owners) assert.equal(owners.get(account), playerId);
assert.equal(owners.get(shigetsu), identity.archivePlayerId);
assert.notEqual(owners.get(shigetsu), owners.get(kur0patbI4));

const series = new Set(parent.maps.map(map => map.seriesKey));
const mapIds = new Set(parent.maps.map(map => map.matchId));
assert.equal(mapIds.size, parent.maps.length);
const archiveSeries = Map.groupBy(archive.maps, map => map.seriesKey);
const membership = [];
const added = [];
for (const item of review.result.filter(row => row.complete && !row.reserved && !row.overlaps)) {
  assert.deepEqual(item.missingAccounts, [shigetsu]);
  assert(!series.has(item.seriesKey));
  series.add(item.seriesKey);
  const maps = archiveSeries.get(item.seriesKey);
  assert([2,3].includes(maps?.length));
  assert.deepEqual(maps.map(m => m.matchId), item.mapIds);
  assert.deepEqual(item.mapIds, item.valveMapIds);
  for (const map of maps) {
    assert(!mapIds.has(map.matchId));
    mapIds.add(map.matchId);
    assert(map.isPro && map.outcomeReceiptId && BigInt(map.startedAtUs) < BigInt(map.completedAtUs));
    for (const clock of [map.completedAtUs, map.fetchedAtUs, map.labelVerifiedAtUs,
      ...map.factClocks.flatMap(fact => [fact.eventAtUs,fact.knownAtUs,fact.fetchedAtUs,fact.recordedAtUs])]) {
      if (clock !== null) assert(BigInt(clock) < cutoff);
    }
    const sides = canonicalSides(map, owners, true);
    assert.deepEqual(sides, {teamA:map.teamA, teamB:map.teamB});
    assert([...map.teamA,...map.teamB].some(slot => slot.accountId === shigetsu));
    added.push(map);
  }
  membership.push({seriesKey:item.seriesKey, matchIds:item.mapIds});
}
assert.equal(membership.length, review.candidateSeries);
assert.equal(added.length, review.candidateMaps);
assert.equal(membership.length, 4);
assert.equal(added.length, 9);
const maps = [...parent.maps, ...added];
assert.equal(maps.length, 1396);

const count = (rows, accountId) => rows.filter(map =>
  [...map.teamA,...map.teamB].some(slot => slot.accountId === accountId)).length;
const summary = Object.fromEntries([shigetsu,kur0patbI4].map(account => [
  account, {playerId:owners.get(account), before:count(parent.maps,account), after:count(maps,account)},
]));
assert.deepEqual(summary[shigetsu], {playerId:identity.archivePlayerId, before:0, after:9});
assert(summary[kur0patbI4].before >= 5);
assert.equal(summary[kur0patbI4].before, summary[kur0patbI4].after);

const candidate = {
  ...parent, evidenceCutoff:review.checkedAt,
  parent:{sha256:review.baseSha, evidenceCutoff:parent.evidenceCutoff, admittedMaps:parent.maps.length},
  supplements:[...parent.supplements, {
    leagueId:review.league, reviewSha256:reviewSha, reserveSha256:review.reserveSha, graphSha256:review.valveSha,
    inventorySha256:review.archiveSha, detailSha256:review.detailSha,
    identity:{accountId:shigetsu, candidatePlayerId:identity.archivePlayerId, rosterPlayerId:identity.rosterPlayerId,
      sourceObservationId:proof.observationId, candidateObservationId:archiveProof.observationId},
    membership,
  }],
  identities, maps,
};
const bytes = gzipSync(Buffer.from(JSON.stringify(candidate)));
const digest = sha(bytes);
const path = candidatePath(digest);
try {
  await writeFile(path, bytes, {flag:'wx'});
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
const saved = await readFile(path);
assert.equal(sha(saved), digest);
const replay = JSON.parse(gunzipSync(saved));
assert.deepEqual(replay.maps.slice(0, parent.maps.length), parent.maps);
assert.deepEqual(replay.identities.slice(0, parent.identities.length), parent.identities);
assert.equal(replay.r2.sha256, parent.r2.sha256);
for (const [account, totals] of Object.entries(summary)) assert.equal(count(replay.maps,account), totals.after);
console.log(JSON.stringify({path, sha256:digest, maps:replay.maps.length, seriesAdded:membership.length, players:summary},null,2));
