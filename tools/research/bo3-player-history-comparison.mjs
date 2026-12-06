import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {evaluate} from './bo3-five-replay.mjs';
import {candidateId, developmentPanel, scoreVerifiedBO3Lineups} from './bo3-player-history-contract.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {pinned, sha} from './research-inputs.mjs';

const sources = {
  original: ['.tools/s309-development-inventory-r1.json','ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'],
  expanded: ['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  mapHoldout: ['docs/evidence/s3-01-v1-historical-protocol.json','80e27f796ff1f97d47422d7120d090dec7dddf7b3df4e88855230e7b62a75739'],
  mapRetest: ['docs/evidence/s3-01-v1-retest-protocol.json','14353a129616d4757638ca91916aeb356e3944b45cdb64ab56cb8e21238452f1'],
  reviewed: ['.tools/dl30-round2-input-audit-r2.json','934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'],
  reserved: ['.tools/player-history-reserved-bo5.json','3b418366f489cce03d9df219a3028616fc8a6a66e7ab2cba175b44a27b98bc8e'],
  local: ['.tools/player-history-local-tests.json','75135c07783a7bd883a0aaf478f47fd98fe93ca2cc9fe8c5439cd752fb972227']
};
const premierPath = 'docs/evidence/s3-09-bo3-premier-inventory.json.gz';
const premierSha = 'a2818d2f9374a3c1ef600c150129a9210e60f3cc8789b212d63ed0e7f904cbe8';
const digest = value => sha(JSON.stringify(value));

// Exclude an entire series when any archived sibling or its edition is protected.
export function historyGuard(inventories, blockedIds, blockedSeries, blockedEditions) {
  const index = new Map(), denied = new Set(blockedSeries);
  for (const {source, metadata} of inventories) {
    const editions = new Map(metadata.map(m => [m.matchId, m.leagueId]));
    const aliases = new Map();
    for (const a of source.aliases.filter(a => a.provider === 'opendota')) {
      const key = 'opendota:' + a.providerSeriesId;
      assert(!aliases.has(a.seriesId) || aliases.get(a.seriesId) === key, 'ambiguous series alias');
      aliases.set(a.seriesId, key);
    }
    for (const m of source.candidates) {
      const edition = editions.get(m.matchId), series = aliases.get(m.seriesId);
      const prior = index.get(m.matchId);
      if (prior?.series && series) assert.equal(prior.series, series);
      if (prior?.edition && edition) assert.equal(prior.edition, edition);
      index.set(m.matchId, {edition: edition ?? prior?.edition, series: series ?? prior?.series});
    }
  }
  for (const [id, {edition,series}] of index) {
    if (series && (blockedIds.has(id) || blockedEditions.has(edition))) denied.add(series);
  }
  return m => {
    const entry = index.get(m.matchId);
    if (!entry?.edition || !entry.series || entry.series !== m.seriesKey) return 'unverified_membership';
    if (blockedEditions.has(entry.edition)) return 'protected_edition';
    if (blockedIds.has(m.matchId) || denied.has(entry.series)) return 'protected_series';
    return null;
  };
}

function metrics(rows, field) {
  const observations = rows.map(r => ({probability:r[field], teamAWon:r.teamAWon}));
  const {n,correct,ties,brier,logLoss} = forecastMetrics(observations);
  const reliability = Array.from({length:5}, (_, i) => {
    const bin = observations.filter(r => Math.min(4, Math.floor(r.probability * 5)) === i);
    return {lower:i/5, upper:(i+1)/5, n:bin.length,
      meanProbability:bin.length ? bin.reduce((s,r) => s+r.probability, 0)/bin.length : null,
      observedWinRate:bin.length ? bin.filter(r => r.teamAWon).length/bin.length : null};
  });
  return {n, correct, ties, brier, logLoss, reliability};
}

export function pairedSummary(rows) {
  assert.equal(new Set(rows.map(r => r.seriesId)).size, rows.length);
  assert(rows.every(r => (r.direct === null) === (r.candidate === null)), 'asymmetric coverage');
  const paired = rows.filter(r => r.direct !== null);
  const baseline = metrics(paired, 'direct'), candidate = metrics(paired, 'candidate');
  return {played:rows.length, paired:paired.length, baseline, candidate,
    changedFavourite:paired.filter(r => Math.sign(r.direct - 0.5) !== Math.sign(r.candidate - 0.5)).length,
    bothImproved:paired.length > 0 && candidate.brier < baseline.brier && candidate.logLoss < baseline.logLoss};
}

export function verdict(byEdition) {
  assert.deepEqual(Object.keys(byEdition).sort(), Object.keys(developmentPanel.scoredByEdition).sort());
  if (Object.entries(byEdition).some(([id, s]) => s.paired !== developmentPanel.scoredByEdition[id])) return 'insufficient_coverage';
  return Object.values(byEdition).every(s => s.bothImproved) ? 'passed_development_only' : 'failed_development_rule';
}

export async function compare() {
  const input = Object.fromEntries(await Promise.all(Object.entries(sources).map(async ([k,p]) => [k, await pinned(...p)])));
  const compressed = await readFile(premierPath);
  assert.equal(sha(compressed), premierSha);
  const editions = new Set([...Object.keys(developmentPanel.scoredByEdition), ...input.reviewed.historyReview.protectedLeagues,
    ...[input.mapHoldout, input.mapRetest].flatMap(p => p.request.events.map(e => e.leagueId))]);
  const reviewed = input.reviewed.historyReview.removed;
  const guard = historyGuard([input.original, input.expanded, JSON.parse(gunzipSync(compressed))],
    new Set([...input.reserved.excludedIds, ...reviewed.map(r => r.mapId), ...input.local.rows.map(r => r.mapId)]),
    new Set([...input.reserved.excludedSeries, ...reviewed.map(r => r.series), ...input.local.rows.filter(r => r.seriesId).map(r => 'opendota:'+r.seriesId)]), editions);
  const features = new Map(), historyEvidence = new Map(), exclusions = new Map(), historySets = new Map();
  const priorRemovalIds = new Set(reviewed.map(m => m.mapId)), overlapIds = new Set();
  let affectedSeries = 0;
  const replay = await evaluate(({seriesId, target, used, reasons, after}) => {
    assert(!features.has(seriesId) && Number.isFinite(after));
    const allowed = [], removed = [];
    for (const map of used) {
      const reason = guard(map);
      if (reason) {
        removed.push(map.matchId);
        exclusions.set(map.matchId, {matchId:map.matchId, seriesKey:map.seriesKey, reason});
      } else {
        allowed.push(map);
        if (!historyEvidence.has(map.matchId)) {
          const {matchId, seriesKey, startedAtUs, completedAtUs, fetchedAtUs, labelVerifiedAtUs,
            outcomeReceiptId, payloadSha256, factClocks} = map;
          historyEvidence.set(matchId, {matchId, seriesKey, startedAtUs, completedAtUs, fetchedAtUs, labelVerifiedAtUs,
            outcomeReceiptId, payloadSha256, factClocks});
        }
      }
    }
    const overlaps = removed.filter(id => priorRemovalIds.has(id));
    if (overlaps.length) affectedSeries++;
    for (const id of overlaps) overlapIds.add(id);
    const membership = {allowed:allowed.map(m => m.matchId).sort(), removed:removed.sort()};
    const historySetSha256 = digest(membership);
    historySets.set(historySetSha256, membership);
    let players;
    const result = replayRolling(allowed, [], target, reasons, 'per_map', undefined, undefined,
      (teamA, teamB) => { players = {teamA, teamB}; });
    const counts = new Map();
    for (const m of allowed) for (const p of [...m.teamA, ...m.teamB]) {
      const key = p.playerId+'/'+p.accountId;
      counts.set(key, 1 + (counts.get(key) ?? 0));
    }
    for (const p of [...players.teamA, ...players.teamB]) assert.equal(p.completedMaps, counts.get(p.playerId+'/'+p.accountId) ?? 0);
    const direct = result.difference === null ? null : eloLink(result.difference);
    const candidate = scoreVerifiedBO3Lineups(players.teamA, players.teamB);
    assert.equal(direct === null, candidate === null);
    features.set(seriesId, {seriesId, openingMapId:target.targetMatchId, cutoffAtUs:target.cutoffAtUs, lineup:target.lineup,
      historySetSha256, archivedDirect:after, ...players, direct, candidate, reasons:result.reasons});
  });
  assert.equal(sha(JSON.stringify(replay, null, 2)+'\n'), developmentPanel.sha256, 'archived replay changed');
  assert.equal(features.size, 143);
  const snapshots = replay.rows.map(r => {
    if (r.after === null) {
      assert(!features.has(r.seriesId));
      return {edition:r.edition, seriesId:r.seriesId, direct:null, candidate:null, reasons:r.reasons};
    }
    const frame = features.get(r.seriesId);
    assert.equal(frame.archivedDirect, r.after);
    return {edition:r.edition, teamIds:r.teamIds, ...frame};
  });
  // Commit to the label-free snapshots before attaching any verified outcome to a score.
  const snapshotsSha256 = digest(snapshots);
  const rows = snapshots.map((s, i) => ({...s, teamAWon:replay.rows[i].teamAWon ?? null}));
  const byEdition = Object.fromEntries(Object.keys(developmentPanel.scoredByEdition).map(id => [id, pairedSummary(rows.filter(r => r.edition === id))]));
  const codeSha256 = Object.fromEntries(await Promise.all(
    ['bo3-player-history-comparison.mjs','bo3-player-history-contract.mjs','bo3-rolling-core.mjs','bo3-five-replay.mjs']
      .map(async name => [name,sha(await readFile(new URL(name,import.meta.url)))])));
  return {format:'bo3-player-history-comparison-r2', purpose:'development_only', independent:false, deployable:false,
    candidateId, contract:'623c19eb', comparisonProtocol:'79f0d30b', codeSha256, nodeVersion:process.version, availability:replay.availability,
    archivedOverlap:{affectedSeries, distinctPreviouslyRemovedMaps:overlapIds.size},
    baselineSha256:developmentPanel.sha256, sources:{...sources, premier:[premierPath,premierSha]}, excludedEditions:[...editions].sort(),
    historyEvidence:[...historyEvidence.values()], exclusions:[...exclusions.values()], historySets:Object.fromEntries(historySets),
    snapshotsSha256, originalComparison:'blocked_protected_background', byEdition, pooled:pairedSummary(rows), decision:verdict(byEdition), rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out,...extra] = process.argv.slice(2);
  assert(out && !extra.length, 'expected a new output file');
  const report = await compare();
  const bytes = JSON.stringify(report)+'\n';
  await writeFile(out, bytes, {flag:'wx'});
  console.log(JSON.stringify({decision:report.decision, scored:report.pooled.paired, sha256:sha(bytes)}));
}
