import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {analyzeEventWindow, observedSeries, pinned, type Meta} from './audit-h3-event-patches.mts';
import {twoWitnessPilots} from './audit-h3-late-pairs.mts';
import {beforePatch, indexDraft} from './audit-h3-pair-history.mts';

const latePlan = ['docs/evidence/s3-04-h3-late-pair-coverage.json',
  '5d56694445744177e1d212c7421873b345237ad3b3c348201916b569bb4e576d'] as const;
const reportPath = 'docs/evidence/s3-04-h3-ewc-calibration-plan.json';
type Pin = readonly [string, string];
type Draft = Parameters<typeof indexDraft>[0] & {receiptSha256: string};
type Target = Parameters<typeof analyzeEventWindow>[1][number];
type Counts = ReturnType<typeof analyzeEventWindow>['targets'];
type Event = {leagueId: string; providerLeagueId: string; name: string; targets: Counts;
  sameEventPairsBeforePatch: Counts; commonWitnessSeries: unknown[]};

function build() {
  const plan = pinned<{eventAudit: Pin; scope: string; periods: {window: string; events: Event[]}[]}>(latePlan);
  assert.equal(plan.scope, 'exposed_development_only');
  const event = plan.periods.find(p => p.window === 'calibration')?.events.find(e => e.providerLeagueId === '19785');
  assert(event, 'Expected the registered Esports World Cup calibration window');
  const {inputs} = pinned<{inputs: {history: Pin; targets: Pin; meta: Pin}}>(plan.eventAudit);
  const meta = pinned<Meta[]>(inputs.meta);
  const eventIds = new Set(meta.filter(m => m.leagueId === event.leagueId).map(m => m.matchId));
  const history = pinned<{maps: Draft[]; syntheticOnly: boolean}>(inputs.history);
  assert.equal(history.syntheticOnly, false);
  const maps = history.maps.filter(m => eventIds.has(m.matchId));
  const byId = new Map(maps.map(m => [m.matchId, m]));
  const ledger = pinned<{scope: string; rows: Target[]}>(inputs.targets);
  assert.equal(ledger.scope, plan.scope);
  const targets = ledger.rows.filter(t => t.window === 'calibration' && eventIds.has(t.matchId));
  const groups = observedSeries(meta);
  const baseline = analyzeEventWindow(maps, targets, groups, 'calibration');
  assert.deepEqual(baseline.targets, event.targets);
  assert.deepEqual(baseline.sameEventPairsBeforePatch, event.sameEventPairsBeforePatch);
  assert.deepEqual(baseline.pilots, event.commonWitnessSeries);
  assert.equal(baseline.pilots.length, 0);

  // This event has no previously verified headers in the preceding replay audits.
  const candidates = twoWitnessPilots(maps, targets, groups, new Map()).sort((a, b) =>
    a.requiredHeaderIds.length - b.requiredHeaderIds.length ||
    Number(BigInt(byId.get(a.targetMatchIds[0]!)!.startedAtUs) - BigInt(byId.get(b.targetMatchIds[0]!)!.startedAtUs)) ||
    a.seriesKey.localeCompare(b.seriesKey, 'en'));
  const pilot = candidates[0] ?? null;
  const earlier = pilot?.earlierMatchIds.map(id => indexDraft(byId.get(id)!)) ?? [];
  const coverage = (pilot?.targetMatchIds ?? []).map(matchId => {
    const m = byId.get(matchId)!;
    const side = (dire: boolean) => m.players.filter(p => (p.slot >= 128) === dire).map(p => p.heroId);
    const counts = beforePatch(earlier, matchId, m.seriesId, BigInt(m.startedAtUs), side(false), side(true));
    assert(counts.priorMaps === 2 && counts.allyA > 0 && counts.allyB > 0 && counts.enemy > 0);
    return {matchId, ...counts};
  });
  const requestedMaps = (pilot?.requiredHeaderIds ?? []).map(id => {
    const {matchId, seriesId, startedAtUs, completedAtUs, receiptSha256} = byId.get(id)!;
    return {matchId, seriesId, startedAtUs, completedAtUs, receiptSha256};
  });
  return {format: 'h3-ewc-calibration-plan-v1', scope: plan.scope, window: 'calibration',
    event: event.name, providerLeagueId: event.providerLeagueId, latePlan, inputs,
    targets: baseline.targets, anyNumberOfEarlierDrafts: baseline.sameEventPairsBeforePatch,
    singleWitnessMultiMapSeries: baseline.pilots.length, twoWitnessMultiMapSeries: candidates.length,
    mapsInTwoWitnessSeries: candidates.reduce((total, candidate) => total + candidate.targetMatchIds.length, 0),
    selectionOrder: ['fewest_required_headers', 'earliest_first_target', 'series_key'],
    candidates, pilot, coverage, requestedMaps, replaysFetched: 0, trainingPerformed: false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert(mode === 'write' || mode === 'verify', 'Expected write or verify');
  const report = build();
  if (mode === 'write') writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  else assert.deepEqual(report, JSON.parse(readFileSync(reportPath, 'utf8')));
  console.log(JSON.stringify({series: report.twoWitnessMultiMapSeries, maps: report.mapsInTwoWitnessSeries,
    pilot: report.pilot, coverage: report.coverage}));
}
