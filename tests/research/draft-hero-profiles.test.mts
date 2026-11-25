import assert from 'node:assert/strict';
import test from 'node:test';
import {buildDraftHeroCatalogue, createDraftHeroProfileBuilder, describeProfileDeltas} from '../../tools/research/draft-hero-profiles.mts';

const revision = 'a'.repeat(40);
const observedAt = '2026-11-23T10:00:00.000Z';
const source = {provider: 'opendota-dotaconstants', revision,
  url: 'https://raw.githubusercontent.com/odota/dotaconstants/' + revision + '/build/heroes.json',
  observedAt, revisionPublishedAt: '2026-11-22T10:00:00Z', sha256: 'b'.repeat(64)};
const atUs = (at: string) => (BigInt(Date.parse(at)) * 1000n).toString();
const draft = {canonicalPatchId: '15', cutoffAtUs: atUs('2026-11-23T12:00:00.000Z'),
  teamA: [1, 2, 3, 4, 5], teamB: [6, 7, 8, 9, 10]};
const raw = Object.fromEntries(Array.from({length: 10}, (_, i) => [String(i + 1), {
  id: i + 1, name: 'npc_dota_hero_test_' + (i + 1), localized_name: 'Synthetic Hero ' + (i + 1),
  primary_attr: 'str', attack_type: i < 5 ? 'Ranged' : 'Melee', roles: i < 5 ? ['Nuker', 'Disabler'] : ['Pusher'],
  attack_range: i < 5 ? 550 : 150, move_speed: 300, base_armor: -1, base_attack_min: 24, base_attack_max: 29,
  base_str: 20, base_agi: 18, base_int: 16, str_gain: 2.8, agi_gain: 2, int_gain: 1.5, cm_enabled: true, img: 'ignored',
}]));
const catalogue = buildDraftHeroCatalogue(raw, source);
const binding = {canonicalPatchId: '15', boundSourceSha256: source.sha256, evidenceSha256: 'c'.repeat(64),
  verifiedAt: '2026-11-23T11:00:00.000Z'};

test('builds a sorted versioned catalogue and drops unneeded source fields', () => {
  assert.deepEqual(catalogue.heroes.map(hero => hero.id), [...draft.teamA, ...draft.teamB]);
  assert.deepEqual(catalogue.heroes[0]!.roles, ['Disabler', 'Nuker']);
  assert.equal('img' in catalogue.heroes[0]!, false);
  assert.throws(() => buildDraftHeroCatalogue({'11': raw['1']}, source), /hero_catalogue_id_mismatch/);
});

test('shows descriptive capability coverage and keeps inferred model features unavailable with missing data', () => {
  const build = createDraftHeroProfileBuilder(catalogue);
  const result = build(draft);
  assert.equal(result.teamA.control, 5);
  assert.equal(result.teamB.push, 5);
  assert.equal(result.teamA.meanAttackRange, 550);
  assert.deepEqual(result.reasons, ['CATALOGUE_PATCH_UNVERIFIED']);
  assert.equal(result.features, null);
  assert.equal(describeProfileDeltas(result.teamA,result.teamB)?.controlHeroCountDelta,5);
  assert.equal(describeProfileDeltas(result.teamB,result.teamA)?.controlHeroCountDelta,-5);
  const missing = build({...draft, teamB: [6, 7, 8, 9, 42]});
  assert.equal(describeProfileDeltas(missing.teamA,missing.teamB),null);
  assert.equal(missing.teamB.cards.at(-1)!.profile, null);
  assert.equal(missing.teamB.cataloguedHeroes, 4);
  assert.equal(missing.teamB.meanAttackRange, null);
  assert.equal(missing.teamB.push, null);
  assert.ok(missing.reasons.includes('HERO_PROFILE_MISSING'));
  assert.throws(() => build({...draft, teamB: [5, 6, 7, 8, 9]}), /duplicate_target_hero/);
});

test('gates model candidates on exact patch proofs and chronology, with opposite signs after swapping sides', () => {
  const build = createDraftHeroProfileBuilder({...catalogue, patchBinding: binding});
  const report = build(draft);
  assert.equal(report.features?.meanAttackRangeDelta, 400);
  assert.equal(report.features?.controlHeroCountDelta, 5);
  assert.equal(report.features?.pushHeroCountDelta, -5);
  assert.deepEqual(Object.keys(report.features!), report.featureOrder);
  assert.equal(report.deployable, false);
  const reverse = build({...draft, teamA: draft.teamB, teamB: draft.teamA});
  for (const key of Object.keys(report.features!) as (keyof NonNullable<typeof report.features>)[]) {
    assert.equal(report.features![key] + reverse.features![key], 0);
  }
  assert.deepEqual(build({...draft, canonicalPatchId: '16'}).reasons, ['CATALOGUE_PATCH_MISMATCH']);
  assert.ok(build({...draft, cutoffAtUs: atUs(binding.verifiedAt)}).reasons.includes('CATALOGUE_PATCH_PROOF_NOT_AVAILABLE_BEFORE_CUTOFF'));
  assert.ok(build({...draft, cutoffAtUs: atUs(observedAt)}).reasons.includes('CATALOGUE_NOT_AVAILABLE_BEFORE_CUTOFF'));
  assert.throws(() => createDraftHeroProfileBuilder({...catalogue, patchBinding: {...binding, boundSourceSha256: 'd'.repeat(64)}}));
  report.teamA.cards[0]!.profile!.roles.length = 0;
  assert.equal(build(draft).teamA.control, 5);
});
