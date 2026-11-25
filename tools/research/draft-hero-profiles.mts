import {z} from '../../packages/contracts/node_modules/zod/index.js';

const heroId = z.number().int().positive().max(2147483647);
const patchId = z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime().refine(value => /:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)));
const positive = z.number().finite().positive();
const nonnegative = z.number().finite().nonnegative();
const tag = z.enum(['Carry', 'Support', 'Disabler', 'Initiator', 'Nuker', 'Durable', 'Escape', 'Pusher']);
const profile = z.object({
  id: heroId, name: z.string().regex(/^npc_dota_hero_[a-z0-9_]+$/), localized_name: z.string().min(1).max(120),
  primary_attr: z.enum(['str', 'agi', 'int', 'all']), attack_type: z.enum(['Melee', 'Ranged']),
  roles: z.array(tag).min(1).refine(roles => new Set(roles).size === roles.length),
  attack_range: positive, move_speed: positive, base_armor: z.number().finite(),
  base_attack_min: nonnegative, base_attack_max: nonnegative, base_str: nonnegative, base_agi: nonnegative,
  base_int: nonnegative, str_gain: nonnegative, agi_gain: nonnegative, int_gain: nonnegative, cm_enabled: z.boolean(),
}).refine(value => value.base_attack_min <= value.base_attack_max);
const sourceSchema = z.object({
  provider: z.literal('opendota-dotaconstants'), revision: z.string().regex(/^[a-f0-9]{40}$/),
  url: z.url(), revisionPublishedAt: instant, observedAt: instant, sha256: sha,
}).strict().refine(value => Date.parse(value.revisionPublishedAt) <= Date.parse(value.observedAt) &&
  value.url === 'https://raw.githubusercontent.com/odota/dotaconstants/' + value.revision + '/build/heroes.json');
const catalogueSchema = z.object({
  format: z.literal('draft-hero-profile-catalogue-v1'), source: sourceSchema, heroes: z.array(profile).min(1),
  patchBinding: z.object({canonicalPatchId: patchId, boundSourceSha256: sha, evidenceSha256: sha, verifiedAt: instant}).strict().nullable(),
}).strict().refine(value => value.patchBinding === null || value.patchBinding.boundSourceSha256 === value.source.sha256);
const draftSchema = z.object({
  canonicalPatchId: patchId.nullable(),
  cutoffAtUs: z.string().regex(/^\d{1,19}$/).refine(value => BigInt(value) <= 8640000000000000000n),
  teamA: z.array(heroId).length(5), teamB: z.array(heroId).length(5),
});

export function buildDraftHeroCatalogue(raw: unknown, source: unknown) {
  const entries = Object.entries(z.record(z.string(), profile).parse(raw));
  if (entries.some(([key, hero]) => key !== String(hero.id))) throw Error('hero_catalogue_id_mismatch');
  const heroes = entries.map(([, hero]) => ({...hero, roles: [...hero.roles].sort()})).sort((a, b) => a.id - b.id);
  return catalogueSchema.parse({
    format: 'draft-hero-profile-catalogue-v1', source, heroes, patchBinding: null,
  });
}

const capabilities = {
  control: 'Disabler', initiation: 'Initiator', burst: 'Nuker', durability: 'Durable', escape: 'Escape', push: 'Pusher',
} as const;
export const DRAFT_HERO_PROFILE_FEATURE_ORDER = Object.freeze([
  'meanAttackRangeDelta', 'meanMoveSpeedDelta', 'controlHeroCountDelta', 'initiationHeroCountDelta',
  'burstHeroCountDelta', 'durabilityHeroCountDelta', 'escapeHeroCountDelta', 'pushHeroCountDelta',
] as const);

type HeroProfile = z.infer<typeof profile>;

function summarizeTeam(profiles: ReadonlyMap<number, HeroProfile>, ids: number[]) {
  const cards = ids.map(id => {
    const profile = profiles.get(id);
    return {id, profile: profile ? {...profile, roles: [...profile.roles]} : null};
  });
  const present = cards.flatMap(card => card.profile ? [card.profile] : []);
  const complete = present.length === ids.length;
  const count = (role: z.infer<typeof tag>) => complete ? present.filter(hero => hero.roles.includes(role)).length : null;
  const mean = (field: 'attack_range' | 'move_speed') =>
    complete ? present.reduce((sum, hero) => sum + hero[field], 0) / ids.length : null;
  return {cards, cataloguedHeroes: present.length,
    rangedHeroes: complete ? present.filter(hero => hero.attack_type === 'Ranged').length : null,
    meanAttackRange: mean('attack_range'), meanMoveSpeed: mean('move_speed'),
    control: count(capabilities.control), initiation: count(capabilities.initiation), burst: count(capabilities.burst),
    durability: count(capabilities.durability), escape: count(capabilities.escape), push: count(capabilities.push)};
}

export function describeProfileDeltas(teamA: ReturnType<typeof summarizeTeam>, teamB: ReturnType<typeof summarizeTeam>) {
  if (teamA.cataloguedHeroes !== 5 || teamB.cataloguedHeroes !== 5) return null;
  return {
    meanAttackRangeDelta: teamA.meanAttackRange! - teamB.meanAttackRange!,
    meanMoveSpeedDelta: teamA.meanMoveSpeed! - teamB.meanMoveSpeed!,
    controlHeroCountDelta: teamA.control! - teamB.control!,
    initiationHeroCountDelta: teamA.initiation! - teamB.initiation!,
    burstHeroCountDelta: teamA.burst! - teamB.burst!,
    durabilityHeroCountDelta: teamA.durability! - teamB.durability!,
    escapeHeroCountDelta: teamA.escape! - teamB.escape!,
    pushHeroCountDelta: teamA.push! - teamB.push!,
  };
}

export function createDraftHeroProfileBuilder(input: unknown) {
  const catalogue = catalogueSchema.parse(input);
  const profiles = new Map(catalogue.heroes.map(hero => [hero.id, hero]));
  if (profiles.size !== catalogue.heroes.length) throw Error('duplicate_hero_profile');
  const observedAtUs = BigInt(Date.parse(catalogue.source.observedAt)) * 1000n;

  return (rawDraft: unknown) => {
    const draft = draftSchema.parse(rawDraft);
    if (new Set([...draft.teamA, ...draft.teamB]).size !== 10) throw Error('duplicate_target_hero');
    const cutoff = BigInt(draft.cutoffAtUs), binding = catalogue.patchBinding;
    const teamA = summarizeTeam(profiles, draft.teamA), teamB = summarizeTeam(profiles, draft.teamB);
    const reasons: string[] = [];
    if (teamA.cataloguedHeroes !== 5 || teamB.cataloguedHeroes !== 5) reasons.push('HERO_PROFILE_MISSING');
    if (observedAtUs >= cutoff) reasons.push('CATALOGUE_NOT_AVAILABLE_BEFORE_CUTOFF');
    if (binding === null || draft.canonicalPatchId === null) reasons.push('CATALOGUE_PATCH_UNVERIFIED');
    else {
      if (binding.canonicalPatchId !== draft.canonicalPatchId) reasons.push('CATALOGUE_PATCH_MISMATCH');
      if (BigInt(Date.parse(binding.verifiedAt)) * 1000n >= cutoff) reasons.push('CATALOGUE_PATCH_PROOF_NOT_AVAILABLE_BEFORE_CUTOFF');
    }
    const features = reasons.length ? null : describeProfileDeltas(teamA, teamB);
    return {format: 'draft-hero-profile-features-v1', featureOrder: DRAFT_HERO_PROFILE_FEATURE_ORDER,
      source: {...catalogue.source}, patchBinding: binding ? {...binding} : null, teamA, teamB,
      status: features === null ? 'descriptive_only' : 'computed_research_only', reasons, features, deployable: false};
  };
}
