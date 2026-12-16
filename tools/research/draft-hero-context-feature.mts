import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {pairObservations} from '../../packages/analytics/dist/hero-pairs.js';

const id = z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n);
const utcUs = z.string().regex(/^\d{1,19}$/).refine(value => BigInt(value) <= 8640000000000000000n);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const hero = z.number().int().positive().max(2147483647);
const player = z.object({heroId: hero, slot: z.number().int(), kills: z.number().int().min(0).max(32767).nullable()}).strict();
const mapSchema = z.object({
  matchId: id, seriesId: id.nullable(), canonicalPatchId: id.nullable(), isPro: z.literal(true),
  radiantWin: z.boolean(), startedAtUs: utcUs, completedAtUs: utcUs, knownAtUs: utcUs.nullable(), fetchedAtUs: utcUs,
  receiptSha256: sha, players: z.array(player).length(10),
}).strict();
const historySchema = z.object({
  format: z.literal('verified-draft-hero-context-history-v1'), sourceSha256: sha, syntheticOnly: z.boolean(),
  snapshotAtUs: utcUs, maps: z.array(mapSchema).max(10000),
}).strict();
const scenarioSchema = z.object({
  targetMatchId: id, targetSeriesId: id.nullable(), cutoffAtUs: utcUs, canonicalPatchId: id.nullable(),
  availability: z.enum(['verified_as_of', 'retrospective_diagnostic']),
  teamA: z.array(hero).length(5), teamB: z.array(hero).length(5),
}).strict();

export const DRAFT_HERO_CONTEXT_POLICY = Object.freeze({
  version: 'draft-hero-context-development-v1', lookbackDays: 90, referenceMass: 20,
  featureOrder: Object.freeze(['allySynergyDelta', 'enemyMatchupDelta', 'shorterGameMinutesDelta', 'killsPer10MinutesDelta'] as const),
});
const dayUs = 86400000000n;
const slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132];
const mean = (values: readonly number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const delta = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
const distinct = (values: readonly number[]) => new Set(values).size === values.length;

export function prepareDraftHeroHistory(input: unknown) {
  const history = historySchema.parse(input);
  const snapshotAt = BigInt(history.snapshotAtUs);
  if (new Set(history.maps.map(map => map.matchId)).size !== history.maps.length) throw Error('duplicate_history_map');
  const maps = history.maps.map(map => {
    const start = BigInt(map.startedAtUs), end = BigInt(map.completedAtUs), fetched = BigInt(map.fetchedAtUs);
    const known = map.knownAtUs === null ? null : BigInt(map.knownAtUs);
    if (start >= end || end > fetched || fetched > snapshotAt || known !== null && (known < end || known > snapshotAt)) {
      throw Error('invalid_history_clock');
    }
    const ordered = map.players.slice().sort((a, b) => a.slot - b.slot);
    if (ordered.some((row, index) => row.slot !== slots[index]) || !distinct(ordered.map(row => row.heroId))) {
      throw Error('invalid_history_draft');
    }
    const heroes = ordered.map(row => ({...row, side: row.slot < 128 ? 'radiant' as const : 'dire' as const}));
    return {...map, start, end, known, fetched, heroes, minutes: Number(end - start) / 60000000};
  }).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.matchId.localeCompare(b.matchId));

  return {history, maps};
}

// The caller supplies maps already selected by its provenance and cutoff rules.
export function summarizeDraftHeroHistory(eligible: readonly Pick<
  ReturnType<typeof prepareDraftHeroHistory>['maps'][number], 'matchId' | 'radiantWin' | 'heroes' | 'minutes'>[],
                                          teamA: number[], teamB: number[]) {
  const referenceMass = DRAFT_HERO_CONTEXT_POLICY.referenceMass;
  const heroStats = new Map([...teamA, ...teamB].map(heroId => {
    const games = eligible.flatMap(map => {
      const row = map.heroes.find(member => member.heroId === heroId);
      return row ? [{map, row, won: row.side === 'radiant' ? map.radiantWin : !map.radiantWin}] : [];
    });
    const won = games.filter(game => game.won).length;
    const killGames = games.filter(game => game.row.kills !== null);
    const minutes = mean(games.map(game => game.map.minutes));
    const killMinutes = killGames.reduce((sum, game) => sum + game.map.minutes, 0);
    return [heroId, {
      heroId, nRaw: games.length, nEff: games.length || null, wins: won, winRate: games.length ? won / games.length : null,
      smoothedWinRate: games.length ? (won + referenceMass / 2) / (games.length + referenceMass) : null,
      meanGameMinutes: minutes, killMaps: killGames.length,
      killsPer10Minutes: killMinutes ? 10 * killGames.reduce((sum, game) => sum + game.row.kills!, 0) / killMinutes : null,
    }] as const;
  }));
  function pair(kind: 'ally' | 'enemy', heroA: number, heroB: number) {
    const rows = pairObservations(eligible, kind, heroA, heroB);
    const nRaw = rows.length, wins = rows.filter(row => row.won).length;
    const a = heroStats.get(heroA)!.smoothedWinRate, b = heroStats.get(heroB)!.smoothedWinRate;
    const reference = a === null || b === null ? null : kind === 'ally'
      ? (a + b) / 2
      : a * (1 - b) / (a * (1 - b) + b * (1 - a));
    return {heroA, heroB, nRaw, nEff: nRaw || null, wins, winRate: nRaw ? wins / nRaw : null, reference,
      adjustedEdge: nRaw && reference !== null ? (wins - reference * nRaw) / (nRaw + referenceMass) : null};
  }
  const allyPairs = (team: number[]) => team.flatMap((a, index) => team.slice(index + 1).map(b => pair('ally', a, b)));
  const alliesA = allyPairs(teamA), alliesB = allyPairs(teamB);
  const enemies = teamA.flatMap(a => teamB.map(b => pair('enemy', a, b)));
  const valueMean = <T,>(rows: readonly T[], read: (row: T) => number | null) =>
    mean(rows.flatMap(row => {const value = read(row); return value === null ? [] : [value];}));
  const pairMean = (rows: typeof enemies) => valueMean(rows, row => row.adjustedEdge);
  const heroMean = (team: number[], key: 'meanGameMinutes' | 'killsPer10Minutes') =>
    valueMean(team, heroId => heroStats.get(heroId)![key]);
  const features = {
    allySynergyDelta: delta(pairMean(alliesA), pairMean(alliesB)),
    enemyMatchupDelta: pairMean(enemies),
    shorterGameMinutesDelta: delta(heroMean(teamB, 'meanGameMinutes'), heroMean(teamA, 'meanGameMinutes')),
    killsPer10MinutesDelta: delta(heroMean(teamA, 'killsPer10Minutes'), heroMean(teamB, 'killsPer10Minutes')),
  };
  const heroes = [...heroStats.values()];
  return {features,
    coverage: {
      heroes: heroes.filter(row => row.nRaw > 0).length,
      heroesWithKills: heroes.filter(row => row.killMaps > 0).length,
      alliesA: alliesA.filter(row => row.nRaw > 0).length,
      alliesB: alliesB.filter(row => row.nRaw > 0).length,
      enemies: enemies.filter(row => row.nRaw > 0).length,
    },
    heroStats: heroes, alliesA, alliesB, enemies,
  };
}

export function createDraftHeroContextFeatureBuilder(input: unknown) {
  const {history, maps} = prepareDraftHeroHistory(input);
  return (rawScenario: unknown) => {
    const scenario = scenarioSchema.parse(rawScenario);
    const teamA = scenario.teamA.slice().sort((a, b) => a - b), teamB = scenario.teamB.slice().sort((a, b) => a - b);
    if (!distinct([...teamA, ...teamB])) throw Error('duplicate_target_hero');
    const cutoff = BigInt(scenario.cutoffAtUs);
    const from = cutoff - BigInt(DRAFT_HERO_CONTEXT_POLICY.lookbackDays) * dayUs;
    const reasons: string[] = [];
    if (scenario.canonicalPatchId === null) reasons.push('TARGET_PATCH_UNKNOWN');
    if (scenario.targetSeriesId === null) reasons.push('TARGET_SERIES_UNKNOWN');
    const candidates = reasons.length ? [] : maps.filter(map => map.matchId !== scenario.targetMatchId &&
      map.seriesId !== null && map.seriesId !== scenario.targetSeriesId && map.canonicalPatchId === scenario.canonicalPatchId &&
      map.start >= from && map.end < cutoff);
    const isAvailable = (map: typeof maps[number]) => map.known !== null && map.known < cutoff && map.fetched < cutoff;
    const eligible = scenario.availability === 'verified_as_of' ? candidates.filter(isAvailable) : candidates;
    const mapsWithoutAsOfProof = candidates.filter(map => !isAvailable(map)).length;
    if (!eligible.length && !reasons.length) reasons.push('NO_ELIGIBLE_HISTORY');

    const stats = summarizeDraftHeroHistory(eligible, teamA, teamB);
    if (eligible.length && Object.values(stats.features).some(value => value === null)) reasons.push('INCOMPLETE_FEATURE_COVERAGE');
    return {
      format: 'draft-hero-context-features-v1', policy: DRAFT_HERO_CONTEXT_POLICY, features: stats.features,
      status: reasons.length ? 'insufficient_data' : 'computed_research_only',
      scenario: {...scenario, teamA, teamB}, historySourceSha256: history.sourceSha256, snapshotAtUs: history.snapshotAtUs,
      eligibleMaps: eligible.length, mapsWithoutAsOfProof, usedMatchIds: eligible.map(map => map.matchId),
      coverage: stats.coverage, heroStats: stats.heroStats, alliesA: stats.alliesA, alliesB: stats.alliesB,
      enemies: stats.enemies, reasons, syntheticOnly: history.syntheticOnly, deployable: false,
    };
  };
}
