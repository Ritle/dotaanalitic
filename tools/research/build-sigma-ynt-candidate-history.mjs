import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {gunzipSync, gzipSync} from 'node:zlib';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {pinned, sha} from './research-inputs.mjs';

const dir = '.tools/epl-monitor-preparation/';
const packet = (prefix, digest) => pinned(dir + prefix + digest + '.json', digest);
const clockSha = '8fdf5306a731780d3dd8472f4607f8882ace91d749dd60b7889ee86a54069ea7';
const clocks = await packet('sigma-ynt-candidate-evidence-', clockSha);
const trial = await packet('sigma-ynt-history-trial-', clocks.trialSha);
const audit = await packet('legends-prior-bo3-review-', trial.reviewSha);
const reserve = await packet('legends-reserve-', audit.reserveSha);
assert.equal(trial.database, clocks.database);
assert.equal(audit.base, reserve.base);
const filename = digest => dir + 'epl-bo3-history-candidate-' + digest + '.json.gz';
const baseBytes = await readFile(filename(audit.base));
assert.equal(sha(baseBytes), audit.base);
const base = JSON.parse(gunzipSync(baseBytes));
assert.equal(base.format, 'epl-bo3-history-candidate-v2');
assert.equal(base.usage, 'future-window-preparation');
assert.equal(base.maps.length, 1370);
const us = iso => String(BigInt(Date.parse(iso)) * 1000n);
const cutoff = BigInt(us(clocks.evidenceCutoff));
const earlier = value => assert(BigInt(value) < cutoff);
earlier(us(base.evidenceCutoff));

const identities = [...base.identities];
const proofs = new Map(identities.map(p => [p.observationId, p]));
for (const proof of clocks.evidence) {
  for (const date of [proof.eventAt, proof.knownAt, proof.fetchedAt]) if (date !== null) earlier(us(date));
  const existing = proofs.get(proof.observationId);
  if (existing) {
    assert.deepEqual(existing, proof);
    continue;
  }
  // The trial database is a clone. A new local ID must be free in the parent.
  assert(!identities.some(p => p.playerId === proof.playerId || p.externalAccountId === proof.externalAccountId));
  assert.equal(proof.status, 'verified');
  identities.push(proof);
  proofs.set(proof.observationId, proof);
}
const {owners} = verifiedLinks({evidence:identities});
const oldOwners = verifiedLinks({evidence:base.identities}).owners;
for (const map of base.maps) {
  for (const {accountId} of [...map.teamA, ...map.teamB]) assert.equal(owners.get(accountId), oldOwners.get(accountId));
}

const maps = [...base.maps];
const mapIds = new Set(maps.map(m => m.matchId));
const seriesKeys = new Set(maps.map(m => m.seriesKey));
const facts = Map.groupBy(clocks.rows, r => r.matchId);
const membership = [];
const leagueId = '15138';
const graphSha = '52f7b843b89c971112b6da827a73cbbc2464a7a779d473b9f89f70a045698f98';
const graph = await packet('legends-graph-' + leagueId + '-', graphSha);
assert.equal(sha(graph.rawBody), graph.source.payloadSha256);
earlier(us(graph.source.fetchedAt));
const valveSeries = JSON.parse(graph.rawBody).series_infos;
for (const {seriesKey, maps:group} of trial.series) {
  assert(!seriesKeys.has(seriesKey));
  seriesKeys.add(seriesKey);
  const review = audit.series.find(s => s.key === seriesKey);
  const entry = reserve.result.find(s => s.key === seriesKey);
  assert(review.complete && review.tier === 'premium');
  assert.equal(entry.reserved, false);
  assert.equal(entry.inCandidate, false);
  assert.equal(entry.league, leagueId);
  assert.equal(entry.graphSha, graphSha);
  const valve = valveSeries.find(s => 'opendota:' + s.series_id === seriesKey);
  assert.equal(valve.series_type, 1);
  const ids = group.map(row => row.matchId);
  for (const expected of [valve.match_ids, entry.mapIds, review.maps.map(m => m.id)]) assert.deepEqual(ids, expected);
  const wins = new Map();
  for (const [i, {matchId, slots, outcome, receiptId}] of group.entries()) {
    assert(!mapIds.has(matchId));
    mapIds.add(matchId);
    const src = await packet('legends-map-' + matchId + '-', review.maps[i].digest);
    const raw = JSON.parse(src.rawBody);
    assert.equal(String(raw.match_id), matchId);
    assert.equal(String(raw.leagueid), leagueId);
    assert.equal('opendota:' + raw.series_id, seriesKey);
    assert.deepEqual([raw.radiant_team_id, raw.dire_team_id].sort(), [valve.team_id_1, valve.team_id_2].sort());
    assert.equal(outcome.status, 'verified');
    assert.equal(outcome.matchId, matchId);
    assert.equal(outcome.outcomeReceiptId, receiptId);
    assert.equal(outcome.sourceEvidence.receiptId, receiptId);
    assert.equal(sha(src.rawBody), src.source.payloadSha256);
    assert.equal(outcome.sourceEvidence.payloadSha256, src.source.payloadSha256);
    assert.equal(outcome.sourceEvidence.receiptFetchedAt, src.source.fetchedAt);
    assert.equal(Date.parse(outcome.startedAt), raw.start_time * 1000);
    assert.equal(Date.parse(outcome.completedAt), (raw.start_time + raw.duration) * 1000);
    assert(raw.duration > 0);
    if (i) assert(group[i-1].outcome.completedAt <= outcome.startedAt);
    assert.equal(typeof raw.radiant_win, 'boolean');
    assert.equal(outcome.teamAWon, raw.radiant_win);
    assert(![...wins.values()].includes(2));
    const winner = raw.radiant_win ? raw.radiant_team_id : raw.dire_team_id;
    wins.set(winner, (wins.get(winner) ?? 0) + 1);
    const players = raw.players.toSorted((a,b) => a.player_slot - b.player_slot);
    assert.deepEqual(players.map(p => p.player_slot), [0,1,2,3,4,128,129,130,131,132]);
    assert.deepEqual(slots, players.map(p => ({slot:p.player_slot, side:p.player_slot < 128 ? 'radiant' : 'dire',
      account:String(p.account_id), player:owners.get(String(p.account_id))})));
    const sides = slots.map(p => ({accountId:p.account, playerId:p.player}));
    assert(sides.every(p => p.playerId));
    assert.equal(new Set(sides.map(p => p.playerId)).size, 10);
    const factClocks = facts.get(matchId).map(({matchId:_, ...fact}) => fact);
    for (const field of ['players','pro_classification','identity_resolution','radiant_win','series_id']) {
      assert(factClocks.some(f => f.field === field));
    }
    for (const f of factClocks) {
      for (const t of [f.eventAtUs,f.knownAtUs,f.fetchedAtUs,f.recordedAtUs]) if (t !== null) earlier(t);
    }
    const map = {matchId, seriesKey, startedAtUs:us(outcome.startedAt), completedAtUs:us(outcome.completedAt),
      isPro:true, teamA:sides.slice(0,5), teamB:sides.slice(5), teamAWon:outcome.teamAWon,
      outcomeReceiptId:receiptId, payloadSha256:src.source.payloadSha256, fetchedAtUs:us(src.source.fetchedAt),
      labelVerifiedAtUs:us(outcome.labelVerifiedAt), factClocks};
    for (const t of [map.startedAtUs,map.completedAtUs,map.fetchedAtUs,map.labelVerifiedAtUs]) earlier(t);
    maps.push(map);
  }
  assert.equal(Math.max(...wins.values()), 2);
  membership.push({seriesKey, matchIds:ids});
}
assert.equal(membership.length, 2);
assert.equal(maps.length, 1375);
const candidate = {...base, evidenceCutoff:clocks.evidenceCutoff,
  parent:{sha256:audit.base, evidenceCutoff:base.evidenceCutoff, admittedMaps:base.maps.length},
  supplements:[...base.supplements, {leagueId, receiptDatabase:trial.database, trialSha256:clocks.trialSha,
    clockSha256:clockSha, reviewSha256:trial.reviewSha, reserveSha256:audit.reserveSha, graphSha256:graphSha, membership}],
  identities, maps};
const bytes = gzipSync(Buffer.from(JSON.stringify(candidate)));
const digest = sha(bytes);
const path = filename(digest);
try { await writeFile(path, bytes, {flag:'wx'}); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const saved = await readFile(path);
assert.equal(sha(saved), digest);
const replay = JSON.parse(gunzipSync(saved));
assert.deepEqual(replay.maps.slice(0,base.maps.length), base.maps);
const replayOwners = verifiedLinks({evidence:replay.identities}).owners;
const roster = await pinned('.tools/epl-stratz-review-snapshot.json','b9e9596b42802091e32028850c3e601c06dc2269ef5d5309e91d00b9c1c38011');
const team = roster.stages.flatMap(s => s.teams).find(t => t.providerTeamId === '139664');
// Reviewed account references in docs/EPL_STRATZ_REVIEW_20261209.md.
const accounts = {'28192':'221532774','29741':'113112046','41869':'383361785','46267':'1041276674','55723':'838547248'};
function count(history, links, account) {
  const player = links.get(account);
  if (!player) return null;
  return history.filter(m => [...m.teamA,...m.teamB].some(p => links.get(p.accountId) === player)).length;
}
assert.deepEqual(team.players.map(p => p.providerPlayerId).sort(), Object.keys(accounts).sort());
const coverage = team.players.map(({name,providerPlayerId}) => {
  const account = accounts[providerPlayerId];
  return {name,account,before:count(base.maps,oldOwners,account),after:count(replay.maps,replayOwners,account)};
});
console.log(JSON.stringify({path,sha256:digest,maps:replay.maps.length,coverage},null,2));
