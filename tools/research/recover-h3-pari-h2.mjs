/** Reconstruct additional targets against the unchanged R2 history, without labels or scoring. */
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {prepareV1PerMapFeatureHistory} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder, V1_FEATURE_POLICY} from '../../packages/prediction/dist/index.js';
import {boundedJson, digest, sha} from './post-draft-dataset.mjs';
import {bindHeroHistory} from './post-draft-player-hero-audit.mjs';

const queueSha = 'e6a71903e616684a973f2b27f4af2c0497dbc79aa16b0dde8f238ea1a6357ce8';
const lineupDigest = '8d38e889ea0a61000457fd1e90af334b62d9958a5a9390c7bcbe24c9afdec512';
const controls = ['1161529','1161942','1162416','1162593'];
const extra = ['1161737','1161826','1162953'];
const us = iso => (BigInt(Date.parse(iso))*1000n).toString();
const index = rows => {
  const result = new Map(rows.map(r => [r.matchId, r]));
  assert.equal(result.size, rows.length, 'duplicate_map');
  return result;
};
async function pinned(path, checksum) {
  const file = await boundedJson(path);
  assert.equal(file.sha256, checksum, 'source_changed:' + path);
  return file.value;
}

// Only the originally admitted history is used, including the 28 history-only additions.
export async function historyBuilders(base, h2, selectedAt) {
  const manifest = await pinned(join(base, '.tools/s304-hero-dataset-r1/manifest.json'), h2.manifestSha256);
  const load = key => pinned(join(base, manifest.inputs[key].path), manifest.inputs[key].sha256);
  const {source} = await load('source');
  const prepared = prepareV1PerMapFeatureHistory(source);
  const candidates = index(source.candidates);
  const heroes = (await load('capture')).heroes;
  const plans = index((await load('importPlan')).plan.maps);
  for (const matchId of h2.targetLedger.addedHistoryOnlyIds) {
    const m = candidates.get(matchId), p = plans.get(matchId);
    assert(m && p && p.reasons.length === 0);
    heroes.push({matchId, dataRevision:m.dataRevision, receiptId:m.outcome.outcomeReceiptId,
      sourceSha256:p.projectionSha256,
      players:p.members.map(x => ({player_slot:x.slot, hero_id:x.heroId, player_id:x.playerId})),
      receiptPlayers:p.members.map(x => ({player_slot:x.slot, hero_id:x.heroId, account_id:Number(x.accountId)}))});
  }
  const bound = index(bindHeroHistory(prepared, source, heroes, (await load('inventory')).maps).maps);
  const practiceHistory = {format:'verified-player-hero-history-v1', syntheticOnly:false,
    sourceSha256:manifest.inputs.source.sha256, fromAtUs:us(source.request.fromAt), toAtUs:us(source.request.toAt),
    snapshotAtUs:prepared.snapshotAtUs, maps:prepared.maps.map(m => {
      const row = bound.get(m.matchId);
      return {matchId:m.matchId, startedAtUs:m.startedAtUs, completedAtUs:m.completedAtUs, fetchedAtUs:m.fetchedAtUs,
        knownAtUs:null, isPro:true, receiptSha256:m.payloadSha256, canonicalPatchId:row?.canonicalPatchId ?? null,
        players:[...m.teamA,...m.teamB].map(p => ({...p, heroId:row?.players.find(x =>
          x.playerId === p.playerId && x.accountId === p.accountId)?.heroId ?? null}))};
    })};
  const runtime = join(base, '.tools/s304-hero-contract-r1/runtime.mjs');
  assert.equal(sha(await readFile(runtime)), manifest.runtimeSha256);
  const {createPlayerHeroFeatureBuilder, FEATURE_POLICY} = await import(pathToFileURL(runtime).href);
  assert.deepEqual(FEATURE_POLICY, manifest.policy.featureContract);
  assert(!prepared.syntheticOnly && V1_FEATURE_POLICY.scale === 400 && V1_FEATURE_POLICY.minCompletedProMapsPerPlayer === 5);
  // Selection was made later. Do not backdate the projection or admit any later identities or maps.
  assert(BigInt(us(selectedAt)) > BigInt(prepared.snapshotAtUs));
  const accounts = new Map();
  for (const i of prepared.identities) {
    if (i.status !== 'verified' || !i.evidenceRef) continue;
    assert(Date.parse(i.fetchedAt) <= Date.parse(source.request.snapshotAt));
    const key = i.externalAccountId;
    if (!accounts.has(key)) accounts.set(key, new Set());
    accounts.get(key).add(i.playerId);
  }
  const build = (excluded, supplement) => {
    const snapshotAtUs = us(selectedAt);
    const maps = prepared.maps.filter(m => !excluded.has(m.matchId));
    const practice = practiceHistory.maps.filter(m => !excluded.has(m.matchId));
    let revision = {};
    if (supplement) {
      // Private, separately verified replay only. Never modify R2 or its identity catalogue.
      assert.deepEqual(supplement.maps.map(m => m.matchId), supplement.practice.map(m => m.matchId));
      assert(supplement.maps.every(m => !candidates.has(m.matchId) && !excluded.has(m.matchId)));
      maps.push(...supplement.maps);
      practice.push(...supplement.practice);
      revision = {snapshotAtUs, sourceSha256:digest({base:practiceHistory.sourceSha256, supplement})};
    }
    return {
      elo:createV1FeatureBuilder({...prepared, snapshotAtUs, maps,
        sourceFingerprint:supplement ? digest({base:prepared.sourceFingerprint, supplement}) : prepared.sourceFingerprint}),
      practice:createPlayerHeroFeatureBuilder({...practiceHistory, ...revision, maps:practice}),
      history:index(maps)
    };
  };
  return {accounts, candidates, historyAsOf:source.request.snapshotAt,
    historySha256:manifest.inputs.source.sha256, runtimeSha256:manifest.runtimeSha256,
    ...build(new Set()), excluding:build};
}

export function sidesFromReceipt(players, accounts, teamASide) {
  assert(['radiant','dire'].includes(teamASide) && players.length === 10);
  const members = players.map(([accountId,heroId]) => {
    const ids = accounts.get(accountId);
    assert(ids?.size === 1, 'ambiguous_or_unknown_account');
    assert(Number.isSafeInteger(heroId) && heroId > 0);
    return {accountId, heroId, playerId:[...ids][0]};
  });
  for (const k of ['accountId','playerId','heroId']) assert.equal(new Set(members.map(m => m[k])).size, 10, 'duplicate_' + k);
  const sides = [members.slice(0,5), members.slice(5)];
  return teamASide === 'radiant' ? sides : sides.reverse();
}

export function checkHistory(ids, maps, target, series, extraIds) {
  const cutoff = BigInt(target.startedAtUs);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    const m = maps.get(id);
    assert(m?.isPro === true && !extraIds.has(id) && id !== target.matchId &&
      BigInt(m.startedAtUs) < BigInt(m.completedAtUs) && BigInt(m.completedAtUs) < cutoff, 'invalid_history');
    if (extraIds.has(target.matchId)) {
      assert(![JSON.stringify(['opendota',series]), 'opendota:' + series].includes(m.seriesKey), 'sibling_leak');
    }
  }
}

export function compute(target, sides, selectedAt, builders, revision = lineupDigest) {
  const [teamA,teamB] = sides;
  const members = side => side.map(({accountId,playerId}) => ({accountId,playerId}));
  const scenario = {targetMatchId:target.matchId, cutoffAtUs:target.startedAtUs};
  const selectedAtUs = us(selectedAt);
  const elo = builders.elo({...scenario, schemaVersion:1, teamA:members(teamA), teamB:members(teamB),
    lineup:{basis:'actual_lineup_reconstructed', source:'opendota-sha256:' + target.receipt, selectedAtUs, revision}});
  const practice = builders.practice({...scenario, teamA, teamB, selectedAtUs, sourceSha256:target.receipt,
    canonicalPatchId:null, heroBasis:'reconstructed_final_receipt'});
  assert.equal(elo.status, 'ready', elo.reasons.join(','));
  assert.equal(practice.status, 'computed_research_only', practice.reasons.join(','));
  const values = [Math.log(10)*elo.features.eloDifference/V1_FEATURE_POLICY.scale, practice.feature];
  assert(values.every(Number.isFinite));
  return {elo, practice, values};
}

export async function frozenInputs(base) {
  const {h2:ref} = (await boundedJson('tools/research/h3-expansion-source-pins.json')).value;
  const h2 = await pinned(join(base,ref.path), ref.sha256);
  const frozen = index(h2.rows);
  const features = index((await pinned(join(base,h2.artifacts.features.path),h2.artifacts.features.sha256)).rows);
  assert(!h2.deployable && !h2.syntheticOnly && !h2.independentTest && h2.targetLedger.count === 2232);
  assert.deepEqual(h2.featureOrder, ['eloLogit','observedHeroPracticeLog90Delta']);
  return {ref,h2,frozen,features};
}

export async function recover(base, queuePath, projectionPath) {
  const queue = await pinned(queuePath, queueSha);
  const {value:projection,sha256:projectionSha} = await boundedJson(projectionPath,128*1024);
  const {groups,league,bracketSha256} = projection;
  assert.equal(digest({groups,league,bracketSha256}),lineupDigest,'target_lineups_changed');
  assert.deepEqual(Object.keys(projection.guard).sort(), ['claimsInstalled','eligible','inventorySha256','revisions']);
  assert(typeof projection.guard.claimsInstalled === 'boolean' && /^[a-f0-9]{64}$/.test(projection.guard.inventorySha256));
  assert(Number.isSafeInteger(projection.guard.revisions) && projection.guard.revisions >= queue.protection.revisions);
  assert(Date.parse(projection.selectedAt) >= Date.parse(queue.checkedAt) && Date.parse(projection.selectedAt) <= Date.now());
  const {ref,h2,frozen,features} = await frozenInputs(base);
  assert.equal(projection.format,'h3-pari-lineups-v1');
  assert.equal(projection.league,'20395');
  assert.equal(projection.bracketSha256,queue.sources['20395'].bracketSha256);
  assert.deepEqual(projection.guard.eligible.slice().sort(), [...controls,...extra].sort());
  assert.deepEqual(Object.keys(projection.groups).sort(), [...controls,...extra].sort());
  const builders = await historyBuilders(base,h2,projection.selectedAt);
  const all = index(Object.values(projection.groups).flat());
  const extraIds = new Set(extra.flatMap(sid => projection.groups[sid].map(r => r.matchId)));
  assert(all.size === 17 && extraIds.size === 8);
  const teams = new Map(), checks = [], additions = {};
  // The fifth anchor series contributes only the missing organization ID, never features or outcomes.
  const anchor = queue.series.find(r => r.series === '1161402');
  const bind = (external, local) => {
    assert(local && (!teams.has(external) || teams.get(external) === local), 'team_mapping_conflict');
    teams.set(external,local);
    assert.equal(new Set(teams.values()).size, teams.size);
  };
  for (const sid of controls) {
    for (const target of projection.groups[sid]) {
      const row = frozen.get(target.matchId);
      assert(row.pairedEligible && row.seriesKey === JSON.stringify(['opendota',sid]));
      const i = row.teamASide === 'radiant' ? 0 : 1;
      bind(target.teams[i],row.teamAId);
      bind(target.teams[1-i],row.teamBId);
    }
  }
  const unknown = anchor.teams.map(String).filter(id => !teams.has(id));
  assert.equal(unknown.length,1);
  for (const mid of anchor.maps) {
    const row = frozen.get(mid);
    assert(row.pairedEligible && row.seriesKey === JSON.stringify(['opendota',anchor.series]));
    const other = anchor.teams.map(String).find(id => id !== unknown[0]);
    const remaining = [row.teamAId,row.teamBId].filter(id => id !== teams.get(other));
    assert.equal(remaining.length,1);
    bind(unknown[0],remaining[0]);
  }
  for (const sid of [...controls,...extra]) {
    const group = projection.groups[sid], q = queue.series.find(r => r.series === sid);
    const seriesKey = JSON.stringify(['opendota',sid]);
    const control = controls.includes(sid);
    assert(q.contextStatus === 'contextVerified' && q.lateStatus === (control ? 'included':'outsideFrozenH2'));
    assert.deepEqual(group.map(r => r.matchId),q.maps);
    assert.deepEqual(h2.rows.filter(r => r.seriesKey === seriesKey).map(r => r.matchId).sort(),
      control ? q.maps.slice().sort() : []);
    const rows = [];
    for (const target of group) {
      const {matchId, startedAtUs, players} = target;
      assert.deepEqual(target.teams.map(Number).sort((a,b) => a-b),q.teams);
      assert.equal(target.build,q.builds[matchId]);
      const startedAt = new Date(Number(BigInt(startedAtUs)/1000n)).toISOString();
      assert(startedAt >= '2026-09-01T00:00:00.000Z' && startedAt < '2026-11-05T00:00:00.000Z');
      const [a,b] = target.teams.map(t => BigInt(teams.get(t)));
      const teamASide = a < b ? 'radiant' : 'dire';
      const sides = sidesFromReceipt(players,builders.accounts,teamASide);
      const {elo,practice,values} = compute(target,sides,projection.selectedAt,builders);
      const reverse = compute(target,[sides[1],sides[0]],projection.selectedAt,builders);
      assert(values.every((x,i) => Math.abs(x+reverse.values[i]) <= 1e-12));
      for (const result of [elo,practice]) checkHistory(result.history.usedMatchIds,builders.history,target,sid,extraIds);
      const practicePlayers = [...practice.teamA,...practice.teamB];
      if (control) {
        const old = frozen.get(matchId), scenario = features.get(matchId).feature.scenario;
        assert.equal(old.teamASide,teamASide);
        assert.equal(old.startedAt,startedAt);
        assert.equal(scenario.cutoffAtUs,startedAtUs);
        const sorted = side => side.slice().sort((x,y) => Number(x.accountId)-Number(y.accountId));
        assert.deepEqual(sides.map(sorted),[scenario.teamA,scenario.teamB].map(sorted));
        assert.deepEqual(values,h2.featureOrder.map(k => old.inputs[k]),'frozen_h2_parity');
        assert.deepEqual(practice.history.usedMatchIds,features.get(matchId).feature.history.usedMatchIds);
        checks.push(matchId);
      } else {
        assert(!frozen.has(matchId) && !builders.candidates.has(matchId) && !builders.history.has(matchId));
        const native = [players.slice(0,5),players.slice(5)].map(side => side.sort((x,y) => x[0]<y[0] ? -1:1));
        rows.push({matchId,startedAt,teamASide,lineupSha256:sha(JSON.stringify(native)+'\n'),h2:values,
          openDota:target.receipt,replay:target.replay,build:target.build,minimumPlayerMaps:elo.coverage.minimumPlayerMaps,
          historyMaps:elo.coverage.nRaw,eloHistorySha256:digest(elo.history.usedMatchIds),
          practiceHistorySha256:digest(practice.history.usedMatchIds),practiceMaps:practice.history.usedMatchIds.length,
          zeroObservedPractice:practicePlayers.filter(p => p.nRaw === 0).length,
          unknownHeroObservations:practicePlayers.reduce((n,p) => n+p.heroUnknownMaps,0)});
      }
    }
    if (!control) additions[sid] = {league:projection.league,seriesKey,maps:rows};
  }
  return {format:'h3-pari-h2-recovery-v1',scope:'conditional_previously_exposed_development',window:'development_test',
    sources:{queueSha,projectionSha,bracket:projection.bracketSha256,h2:ref.sha256,history:builders.historySha256,
      practiceRuntime:builders.runtimeSha256,manifest:h2.manifestSha256,features:h2.artifacts.features.sha256},
    guard:projection.guard,historyAsOf:builders.historyAsOf,selectedAt:projection.selectedAt,
    featureOrder:h2.featureOrder,controlMaps:checks,additions,historyPolicy:'frozen_R2_per_map_no_extra_targets_in_history',
    strictEligibleMaps:0,trainingPerformed:false,independentTestPerformed:false,deployable:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [base,queue,projection,output] = process.argv.slice(2);
  const report = await recover(base,queue,projection);
  const raw = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,raw,{flag:'wx'});
  console.log({checksum:sha(raw),controls:report.controlMaps.length,series:Object.keys(report.additions)});
}
