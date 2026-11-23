import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createDraftHeroContextFeatureBuilder, DRAFT_HERO_CONTEXT_POLICY} from './draft-hero-context-feature.mts';

const lookbackUs = BigInt(DRAFT_HERO_CONTEXT_POLICY.lookbackDays) * 86400000000n;
type MapDraft = {matchId: string; seriesId: string | null; startedAtUs: string; completedAtUs: string;
  canonicalPatchId: string | null; knownAtUs: string | null; players: {slot: number; heroId: number}[]};
type Target = {matchId: string; startedAt: string; seriesKey: string; teamASide: 'radiant' | 'dire';
  nominalWindow: string; pairedEligible: boolean};
type Meta = {matchId: string; seriesProvider: string | null; sourceSeriesId: string | null};
type Coverage = {allyA: number; allyB: number; enemy: number};
const together = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`;
const opposed = (a: number, b: number) => `${a}>${b}`;
const allies = (five: number[]) => five.flatMap((a, i) => five.slice(i + 1).map(b => together(a, b)));
const enemies = (a: number[], b: number[]) => a.flatMap(x => b.map(y => opposed(x, y)));

export function indexDraft(map: MapDraft) {
  const radiant = map.players.filter(p => p.slot < 128).map(p => p.heroId);
  const dire = map.players.filter(p => p.slot >= 128).map(p => p.heroId);
  return {mid: map.matchId, series: map.seriesId, start: BigInt(map.startedAtUs), end: BigInt(map.completedAtUs),
    ally: [...allies(radiant), ...allies(dire)], enemy: [...enemies(radiant, dire), ...enemies(dire, radiant)]};
}

// Structural coverage only: which pairs have at least one earlier observation, irrespective of patch.
// Mirroring an opposing pair supports either target orientation. Each target asks for A -> B only.
export function beforePatch(history: ReturnType<typeof indexDraft>[], mid: string, series: string | null,
                            cutoff: bigint, a: number[], b: number[]) {
  const ally = new Set<string>(), enemy = new Set<string>();
  let priorMaps = 0;
  for (const h of history) {
    if (!series || !h.series || h.mid === mid || h.series === series || h.start < cutoff - lookbackUs || h.end >= cutoff) continue;
    priorMaps++;
    for (const pair of h.ally) ally.add(pair);
    for (const pair of h.enemy) enemy.add(pair);
  }
  return {priorMaps, allyA: allies(a).filter(p => ally.has(p)).length, allyB: allies(b).filter(p => ally.has(p)).length,
    enemy: enemies(a, b).filter(p => enemy.has(p)).length};
}

export function countWhole(ids: Set<string>, groups: Map<string, Set<string>>) {
  const complete = [...groups.values()].filter(group => [...group].every(id => ids.has(id)));
  return {maps: ids.size, wholeObservedSeries: complete.length, mapsInWholeSeries: complete.reduce((n, g) => n + g.size, 0)};
}
const supported = (c: Coverage) => c.allyA > 0 && c.allyB > 0 && c.enemy > 0;
const allPairs = (c: Coverage) => c.allyA === 10 && c.allyB === 10 && c.enemy === 25;

function run() {
  const inputs: Record<string, string> = {};
  function pinned(path: string, sha: string) {
    const bytes = readFileSync(path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha, path);
    inputs[path] = sha;
    return JSON.parse(bytes.toString('utf8'));
  }
  const receipt = pinned('docs/evidence/s3-04-h3-development-coverage.json','3e99815196c5af863180ec0a76cb29295793716ae63fcbdd8aedc5e4aae0a6a5');
  const exported = pinned('.tools/s3-04-h3-pair-history.json','afb07045ac57e8f9178d08b9be0dcfa8add182592c03b975cdbfed50d659360d');
  const file = '.tools/s304-hero-dataset-r1/dataset.json', meta = '.tools/s304-r2-metadata-r1.json';
  const dataset = pinned(file, receipt.inputs[file]);
  assert(dataset.syntheticOnly === false && dataset.independentTest === false && exported.syntheticOnly === false);
  const metadata: Meta[] = pinned(meta, receipt.inputs[meta]);
  const groups = new Map<string, Set<string>>();
  for (const m of metadata) {
    if (!m.seriesProvider || !m.sourceSeriesId) continue;
    const key = JSON.stringify([m.seriesProvider, m.sourceSeriesId]);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(m.matchId);
  }
  const pilot = pinned('docs/evidence/s3-04-h3-wallachia-full-client.json','1a162239505fbb55302c479f41142d88816fbc07524a26b89d006d55883aa5a8');
  const pilotIds = new Set<string>(pilot.maps.map((m: {matchId: string}) => m.matchId));
  const build = createDraftHeroContextFeatureBuilder(exported);
  const maps: MapDraft[] = exported.maps;
  const byId = new Map(maps.map(m => [m.matchId, m]));
  const history = maps.map(indexDraft);
  const rows = (dataset.rows as Target[]).filter(t => t.pairedEligible &&
    ['train','validation','calibration','development_test'].includes(t.nominalWindow)).map(t => {
    const map = byId.get(t.matchId);
    assert(map && map.seriesId && t.seriesKey === JSON.stringify(['opendota', map.seriesId]));
    assert.equal(BigInt(Date.parse(t.startedAt)) * 1000n, BigInt(map.startedAtUs));
    assert(t.teamASide === 'radiant' || t.teamASide === 'dire');
    const a = map.players.filter(p => (p.slot < 128) === (t.teamASide === 'radiant')).map(p => p.heroId);
    const b = map.players.filter(p => (p.slot < 128) !== (t.teamASide === 'radiant')).map(p => p.heroId);
    const scenario = {targetMatchId: t.matchId, targetSeriesId: map.seriesId, cutoffAtUs: map.startedAtUs,
      canonicalPatchId: map.canonicalPatchId, teamA: a, teamB: b};
    function actual(availability: string) {
      const r = build({...scenario, availability});
      return {ally: r.features.allySynergyDelta !== null, enemy: r.features.enemyMatchupDelta !== null,
        eligibleMaps: r.eligibleMaps};
    }
    return {matchId: t.matchId, window: t.nominalWindow, seriesKey: t.seriesKey,
      beforePatch: beforePatch(history,t.matchId,map.seriesId,BigInt(map.startedAtUs),a,b),
      retrospective: actual('retrospective_diagnostic'), strict: actual('verified_as_of')};
  });
  function summarize(members: typeof rows) {
    const count = (pred: (r: typeof rows[number]) => boolean) =>
      countWhole(new Set(members.filter(pred).map(r => r.matchId)), groups);
    return {targets: count(() => true), anyPrior: count(r => r.beforePatch.priorMaps > 0),
      bothAlliesBeforePatch: count(r => r.beforePatch.allyA > 0 && r.beforePatch.allyB > 0),
      enemyBeforePatch: count(r => r.beforePatch.enemy > 0), bothBlocksBeforePatch: count(r => supported(r.beforePatch)),
      all45BeforePatch: count(r => allPairs(r.beforePatch)),
      retrospective: count(r => r.retrospective.ally && r.retrospective.enemy),
      strict: count(r => r.strict.ally && r.strict.enemy)};
  }
  const partitions = Object.fromEntries(receipt.partitions.map((p: {window: string; counts: {h2: unknown}}) => {
    const stats = summarize(rows.filter(r => r.window === p.window));
    assert.deepEqual(stats.targets, p.counts.h2);
    return [p.window, stats];
  }));
  const wallachia = summarize(rows.filter(r => pilotIds.has(r.matchId)));
  assert.equal(wallachia.targets.maps, pilotIds.size);
  const report = {format: 'h3-historical-pair-coverage-v1', scope: 'exposed_development_only', inputs,
    snapshotAtUs: exported.snapshotAtUs, policy: DRAFT_HERO_CONTEXT_POLICY.version,
    lookbackDays: DRAFT_HERO_CONTEXT_POLICY.lookbackDays, seriesBasis: receipt.seriesBasis,
    history: {candidates: metadata.length, verifiedExported: maps.length, historyOnlyExported:
      maps.filter(m => dataset.targetLedger.addedHistoryOnlyIds.includes(m.matchId)).length,
      withoutVerifiedOutcome: metadata.filter(m => !byId.has(m.matchId)).map(m => m.matchId),
      withKnownSeries: maps.filter(m => m.seriesId !== null).length, withCanonicalPatch: maps.filter(m => m.canonicalPatchId !== null).length,
      withKnownAt: maps.filter(m => m.knownAtUs !== null).length}, partitions, wallachia,
    trainingPerformed: false, deployable: false, rows};
  const path = 'docs/evidence/s3-04-h3-pair-coverage.json';
  if (process.argv[2] === 'write') {
    const {rows: ledger, ...summary} = report;
    writeFileSync(path, JSON.stringify(summary,null,2).slice(0,-2) + ',\n  "rows": [\n' +
      ledger.map(row => '    ' + JSON.stringify(row)).join(',\n') + '\n  ]\n}\n', {flag: 'wx'});
  } else {
    assert.equal(process.argv[2], 'verify');
    assert.deepEqual(report, JSON.parse(readFileSync(path, 'utf8')));
  }
  console.log(JSON.stringify({history: report.history, wallachia, partitions}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
