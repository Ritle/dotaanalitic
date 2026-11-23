import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {createDraftHeroProfileBuilder} from './draft-hero-profiles.mts';

// This audit is specific to the previously exposed H2 development corpus.
// A different dataset or catalogue needs its own receipt and eligibility review.
const evidence = 'docs/evidence/';
const directory = '.tools/s304-hero-dataset-r1/';
const hashes: Record<string, string> = {};
function pinned(path: string, expected: string) {
  const bytes = readFileSync(path);
  hashes[path] = createHash('sha256').update(bytes).digest('hex');
  assert.equal(hashes[path], expected, path);
  return JSON.parse(bytes.toString('utf8'));
}
function byMatch<T extends {matchId: string}>(rows: T[]) {
  const index = new Map(rows.map(row => [row.matchId, row]));
  assert.equal(index.size, rows.length, 'duplicate match');
  return index;
}
type Target = {matchId: string; seriesKey: string | null; nominalWindow: string | null; startedAt: string; pairedEligible: boolean};
type Inventory = {matchId: string; canonicalPatchId: string | null; providerPatchId: number | null; leagueId: string; finalHeroes: boolean; sourceHeroesAgree: boolean};
type Pick = {player_slot: number; hero_id: number};
type Historical = {matchId: string; isPro: boolean; facts: {knownAtUs: string | null}[]};
type Meta = {matchId: string; seriesProvider: string | null; sourceSeriesId: string | null};
const receipt = JSON.parse(readFileSync(evidence + 's3-04-player-hero-experiment-dataset.json', 'utf8'));
const manifest = pinned(directory + 'manifest.json', receipt.artifacts['manifest.json']);
const dataset = pinned(directory + 'dataset.json', receipt.artifacts['dataset.json']);
function input(name: string) {
  const {path, sha256} = manifest.inputs[name];
  return pinned(path, sha256);
}
const targets = byMatch<Target>(dataset.rows);
const inventory = byMatch<Inventory>(input('inventory').maps);
const picks = byMatch<{matchId: string; players: Pick[]}>(input('capture').heroes);
const source = input('source').source;
const history = byMatch<Historical>(source.candidates);
const meta = byMatch<Meta>(input('metadata'));
const catalogue = pinned(evidence + 's3-04-hero-profile-catalogue-20261123.json', '4dbfd1fb45e925a9ce814ad9ab4d87e99cd1423d0fb0e70d9e3c50e8fb59db42');
const profile = createDraftHeroProfileBuilder(catalogue);
assert.equal(dataset.syntheticOnly, false);
assert.equal(dataset.independentTest, false);
assert.equal(source.syntheticOnly, false);
assert.deepEqual(new Set([...targets.keys(), ...dataset.targetLedger.addedHistoryOnlyIds]), new Set(history.keys()));
assert.deepEqual(new Set(meta.keys()), new Set(history.keys()));
const grouped = new Map<string, string[]>();
for (const row of meta.values()) {
  const key = row.seriesProvider && row.sourceSeriesId ? JSON.stringify([row.seriesProvider, row.sourceSeriesId]) : null;
  const target = targets.get(row.matchId);
  if (target?.seriesKey) assert.equal(target.seriesKey, key);
  if (key) {
    const group = grouped.get(key) ?? [];
    group.push(row.matchId);
    grouped.set(key, group);
  }
}
const rows = [...targets.values()].map(target => {
  const map = inventory.get(target.matchId), draft = picks.get(target.matchId);
  assert(map && draft && history.get(target.matchId)?.isPro === true);
  const slots = draft.players.slice().sort((a,b) => a.player_slot - b.player_slot);
  assert.deepEqual(slots.map(player => player.player_slot), [0,1,2,3,4,128,129,130,131,132]);
  const heroes = slots.map(player => player.hero_id);
  assert(map.finalHeroes && map.sourceHeroesAgree && new Set(heroes).size === 10);
  const result = profile({teamA: heroes.slice(0,5), teamB: heroes.slice(5),
    cutoffAtUs: String(BigInt(Date.parse(target.startedAt)) * 1000n), canonicalPatchId: map.canonicalPatchId});
  // An absent target patch rules out every history-based H3 block, even retrospectively.
  // If this premise changes, run the actual history builder before reporting eligibility.
  assert.equal(map.canonicalPatchId, null);
  const historicalBlocksAvailable = map.canonicalPatchId !== null;
  return {...target, h2: target.pairedEligible, ally: historicalBlocksAvailable, enemy: historicalBlocksAvailable,
    tempo: historicalBlocksAvailable, kills: historicalBlocksAvailable, profile: result.features !== null,
    intersection: target.pairedEligible && historicalBlocksAvailable && result.features !== null,
    tenCatalogued: result.teamA.cataloguedHeroes + result.teamB.cataloguedHeroes === 10,
    providerPatch: map.providerPatchId !== null, lateCatalogue: result.reasons.includes('CATALOGUE_NOT_AVAILABLE_BEFORE_CUTOFF')};
});
const partitions = ['train','validation','calibration','development_test'].map(window => {
  const members = rows.filter(row => row.nominalWindow === window);
  const blocks = ['h2','ally','enemy','tempo','kills','profile','intersection','tenCatalogued','providerPatch','lateCatalogue'] as const;
  const counts = Object.fromEntries(blocks.map(block => {
    const ids = new Set(members.filter(row => row[block]).map(row => row.matchId));
    const keys = new Set(members.filter(row => ids.has(row.matchId) && row.seriesKey).map(row => row.seriesKey!));
    const whole = [...keys].map(key => grouped.get(key)!).filter(group => group.every(id => ids.has(id)));
    return [block, {maps: ids.size, wholeObservedSeries: whole.length, mapsInWholeSeries: whole.reduce((n, group) => n + group.length, 0)}];
  }));
  assert.equal(counts.h2?.maps, dataset.partitions[window].pairedMaps);
  return {window, targets: members.length, observedSeries: new Set(members.map(row => row.seriesKey).filter(Boolean)).size,
    unknownSeriesMaps: members.filter(row => !row.seriesKey).length, counts};
});
const pilot = rows.filter(row => row.nominalWindow === 'development_test' && row.h2 &&
  inventory.get(row.matchId)!.leagueId === '1973' && inventory.get(row.matchId)!.providerPatchId === 60);
const pilotStarts = pilot.map(row => row.startedAt).sort();
const report = {format:'h3-frozen-development-coverage-v1', inputs:hashes, targetMaps:targets.size,
  historyCandidates:history.size, historyOnly:dataset.targetLedger.addedHistoryOnlyIds.length,
  warmup:rows.filter(row => row.nominalWindow === 'warmup').length, outsideWindows:rows.filter(row => row.nominalWindow === null).length,
  targetMapsWithCanonicalPatch:[...inventory.values()].filter(row => row.canonicalPatchId !== null).length,
  historyCandidatesWithKnownFactTime:[...history.values()].filter(row => row.facts.some(fact => fact.knownAtUs !== null)).length,
  capturedTargetMapsWithTenKillFields:[...picks.values()].filter(row => row.players.length === 10 && row.players.every(player => Number.isInteger(Reflect.get(player,'kills')))).length,
  catalogueObservedAt:catalogue.source.observedAt, cataloguePatchBinding:catalogue.patchBinding,
  developmentSourcePilot:{localLeagueId:'1973', providerPatchId:60, maps:pilot.length,
    representedSeries:new Set(pilot.map(row => row.seriesKey).filter(Boolean)).size,
    firstStartedAt:pilotStarts.at(0), lastStartedAt:pilotStarts.at(-1)},
  seriesBasis:'all known members in frozen metadata, remote completeness unknown', partitions,
  scope:'previously_exposed_H2_development_only', trainingPerformed:false, independentTest:false};
const destination = evidence + 's3-04-h3-development-coverage.json';
switch (process.argv[2]) {
  case '--write': writeFileSync(destination, JSON.stringify(report,null,2) + '\n', {flag:'wx'}); break;
  case '--verify': assert.deepEqual(report, JSON.parse(readFileSync(destination,'utf8'))); console.log('Coverage replay matched'); break;
  default: console.log(JSON.stringify(report,null,2));
}
