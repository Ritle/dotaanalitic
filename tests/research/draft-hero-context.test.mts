import assert from 'node:assert/strict';
import test from 'node:test';
import {createDraftHeroContextFeatureBuilder, prepareDraftHeroHistory, summarizeDraftHeroHistory} from '../../tools/research/draft-hero-context-feature.mts';

const cutoff = 1800000000000000n;
const minute = 60000000n;
const sha = 'a'.repeat(64);
const teamA = [1, 2, 3, 4, 5], teamB = [6, 7, 8, 9, 10];
const scenario = {teamA, teamB, targetMatchId: '20', targetSeriesId: '30', canonicalPatchId: '10',
  availability: 'verified_as_of', cutoffAtUs: String(cutoff)};
const historyMap = (id: string, a = teamA, b = teamB, duration = 40) => ({
  matchId: id, seriesId: id as string | null, canonicalPatchId: '10', isPro: true, radiantWin: true,
  startedAtUs: String(cutoff - 120n * minute), completedAtUs: String(cutoff - BigInt(120 - duration) * minute),
  fetchedAtUs: String(cutoff - minute), knownAtUs: String(cutoff - minute), receiptSha256: sha,
  players: [...a, ...b].map((heroId, i) => ({heroId, slot: i < 5 ? i : 128 + i - 5, kills: (i < 5 ? 8 : 2) as number | null})),
});
const build = (maps: ReturnType<typeof historyMap>[]) => createDraftHeroContextFeatureBuilder({
  format: 'verified-draft-hero-context-history-v1', snapshotAtUs: String(cutoff + minute), sourceSha256: sha, syntheticOnly: true, maps,
});

test('research arithmetic matches eligible features while an unknown patch keeps strict output empty', () => {
  const prior = historyMap('1');
  const prepared = prepareDraftHeroHistory({format:'verified-draft-hero-context-history-v1',
    snapshotAtUs:String(cutoff + minute), sourceSha256:sha, syntheticOnly:true, maps:[prior]});
  for (const [a,b] of [[teamA,teamB],[teamB,teamA]]) {
    const run = build([prior]);
    const diagnostic = summarizeDraftHeroHistory(prepared.maps, a!, b!);
    assert.deepEqual(diagnostic.features, run({...scenario,teamA:a,teamB:b}).features);
    assert(Object.values(run({...scenario,canonicalPatchId:null,teamA:a,teamB:b}).features).every(v=>v===null));
  }
});

test('computes directed counters, unordered allies, duration and kills with observable sample sizes', () => {
  const calculate = build([historyMap('1'), historyMap('2', teamA, [11, 12, 13, 14, 15], 20)]);
  const result = calculate(scenario);
  assert.equal(result.status, 'computed_research_only');
  assert.equal(result.alliesA.length, 10);
  assert.equal(result.alliesA[0]!.nRaw, 2);
  assert.equal(result.enemies.length, 25);
  assert.equal(result.enemies[0]!.winRate, 1);
  assert.equal(result.features.shorterGameMinutesDelta, 10);
  assert.ok(Math.abs(result.features.killsPer10MinutesDelta! - (160 / 60 - 0.5)) < 1e-12);
  assert.deepEqual(result.usedMatchIds, ['1', '2']);
  const swapped = calculate({...scenario, teamA: teamB, teamB: [...teamA].reverse()});
  assert.equal(swapped.enemies[0]!.winRate, 0);
  for (const feature of result.policy.featureOrder) {
    assert.ok(Math.abs(result.features[feature]! + swapped.features[feature]!) < 1e-12, feature);
  }
  assert.equal(result.deployable, false);
});

test('excludes whole target series, unknown series, other patches and cutoff-boundary completions', () => {
  const valid = historyMap('1');
  const exactEnd = {...historyMap('2'), completedAtUs: String(cutoff), knownAtUs: String(cutoff), fetchedAtUs: String(cutoff)};
  const otherPatch = {...historyMap('3'), canonicalPatchId: '11'};
  const sibling = {...historyMap('4'), seriesId: '30'};
  const unknown = {...historyMap('5'), seriesId: null};
  const target = historyMap('20');
  const late = {...historyMap('6'), knownAtUs: String(cutoff), fetchedAtUs: String(cutoff)};
  const run = build([valid, exactEnd, otherPatch, sibling, unknown, target, late]);
  assert.deepEqual(run(scenario).usedMatchIds, ['1']);
  const diagnostic = run({...scenario, availability: 'retrospective_diagnostic'});
  assert.deepEqual(diagnostic.usedMatchIds, ['1', '6']);
  assert.equal(diagnostic.mapsWithoutAsOfProof, 1);
  assert.deepEqual(run({...scenario, canonicalPatchId: null}).reasons, ['TARGET_PATCH_UNKNOWN']);
  assert.deepEqual(run({...scenario, targetSeriesId: null}).reasons, ['TARGET_SERIES_UNKNOWN']);
});

test('missing kill rows and unseen heroes stay null, malformed drafts and duplicate maps fail closed', () => {
  const map = historyMap('1', [11, 12, 13, 14, 15]);
  for (const row of map.players) row.kills = null;
  const result = build([map])(scenario);
  assert.equal(result.features.killsPer10MinutesDelta, null);
  assert.equal(result.features.allySynergyDelta, null);
  assert.equal(result.enemies[0]!.winRate, null);
  assert.equal(result.heroStats[0]!.nRaw, 0);
  assert.equal(result.status, 'insufficient_data');
  assert.throws(() => build([map, map]), /duplicate_history_map/);
  assert.throws(() => build([{...map, players: map.players.map(row => ({...row, slot: 0}))}]), /invalid_history_draft/);
  assert.throws(() => build([map])({...scenario, teamA: [1, 2, 3, 4, 6]}), /duplicate_target_hero/);
});
