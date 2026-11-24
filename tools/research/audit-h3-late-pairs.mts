import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {analyzeEventWindow,observedSeries,pinned,type Meta} from './audit-h3-event-patches.mts';
import {beforePatch,indexDraft} from './audit-h3-pair-history.mts';

const eventAudit = ['docs/evidence/s3-04-h3-event-patch-coverage.json','7f17708a68e09addad002e3579c197af30ce7ae922e3cd2d420db2e47bcbb6e7'] as const;
const wallachia = ['docs/evidence/s3-04-h3-wallachia-replay-revisions.json','883efa35e512a857e2bc4fa64d395e24cd4a74813774f35f2611f424ddfddfdc'] as const;
const reportPath = 'docs/evidence/s3-04-h3-late-pair-coverage.json';
const windows = ['validation','calibration','development_test'] as const;
type Pin = [string,string];
type Draft = Parameters<typeof analyzeEventWindow>[0][number];
type Target = Parameters<typeof analyzeEventWindow>[1][number];
type Counts = ReturnType<typeof analyzeEventWindow>['targets'];
type Pilot = ReturnType<typeof analyzeEventWindow>['pilots'][number];
type Event = {leagueId:string;providerLeagueId:string|null;name:string};

export function replayPlan(pilot:Pilot, known:Map<string,string>) {
  const ids = [pilot.earlierMatchId,...pilot.targetMatchIds];
  const knownBuilds = [...new Set(ids.flatMap(id => known.has(id) ? [known.get(id)!] : []))];
  return {...pilot,knownBuildConflict:knownBuilds.length>1,requiredHeaderIds:ids.filter(id => !known.has(id))};
}

// A bounded fallback for a period without a one-witness multi-map series.
// Both historical maps must already be completed when the first target starts.
export function twoWitnessPilots(maps:Draft[],targets:Target[],groups:Map<string,Set<string>>,known:Map<string,string>) {
  assert(new Set(targets.map(t => t.window)).size <= 1,'Expected targets from one period');
  const byId = new Map(maps.map(m => [m.matchId,m]));
  const targetIds = new Set(targets.map(t => t.matchId));
  const history = maps.map(indexDraft).sort((a,b) => Number(b.start-a.start || BigInt(b.mid)-BigInt(a.mid)));
  const pilots = [];
  for (const [seriesKey,group] of groups) {
    if (group.size < 2 || ![...group].every(id => targetIds.has(id))) continue;
    const members = [...group].map(id => byId.get(id)!).sort((a,b) =>
      Number(BigInt(a.startedAtUs)-BigInt(b.startedAtUs) || BigInt(a.matchId)-BigInt(b.matchId)));
    const targetMatchIds = members.map(m => m.matchId);
    const evidence = history.filter(h => h.end < BigInt(members[0]!.startedAtUs)).map(h => {
      const masks = members.map(m => {
        const side = (dire:boolean) => m.players.filter(p => (p.slot >= 128) === dire).map(p => p.heroId);
        const c = beforePatch([h],m.matchId,m.seriesId,BigInt(m.startedAtUs),side(false),side(true));
        return Number(c.allyA>0) | (Number(c.allyB>0)<<1) | (Number(c.enemy>0)<<2);
      });
      return {id:h.mid,masks};
    }).filter(h => h.masks.some(Boolean));
    let best: {seriesKey:string;targetMatchIds:string[];earlierMatchIds:string[];requiredHeaderIds:string[]} | undefined;
    for (const [i,a] of evidence.entries()) {
      for (let j=i+1; j<evidence.length; j++) {
        const b = evidence[j]!;
        if (!a.masks.every((mask,j) => (mask | b.masks[j]!) === 7)) continue;
        const earlierMatchIds = [a.id,b.id];
        const ids = [...earlierMatchIds,...targetMatchIds];
        if (new Set(ids.flatMap(id => known.has(id) ? [known.get(id)!] : [])).size > 1) continue;
        const requiredHeaderIds = ids.filter(id => !known.has(id));
        if (!best || requiredHeaderIds.length < best.requiredHeaderIds.length)
          best = {seriesKey,targetMatchIds,earlierMatchIds,requiredHeaderIds};
      }
    }
    if (best) pilots.push(best);
  }
  return pilots;
}

function total(rows: Counts[]): Counts {
  return rows.reduce((a,r) => ({maps:a.maps+r.maps,wholeObservedSeries:a.wholeObservedSeries+r.wholeObservedSeries,
    mapsInWholeSeries:a.mapsInWholeSeries+r.mapsInWholeSeries}),{maps:0,wholeObservedSeries:0,mapsInWholeSeries:0});
}

function build() {
  const manifest = pinned<{inputs:{history:Pin;targets:Pin;meta:Pin};events:Event[];scope:string}>(eventAudit);
  assert.equal(manifest.scope,'exposed_development_only');
  const hist = pinned<{syntheticOnly:boolean;maps:Draft[]}>(manifest.inputs.history);
  assert.equal(hist.syntheticOnly,false);
  const meta = pinned<Meta[]>(manifest.inputs.meta);
  const ledger = pinned<{rows:Target[];scope:string;partitions:Record<string,{targets:Counts;bothBlocksBeforePatch:Counts}>}>(manifest.inputs.targets);
  assert.equal(ledger.scope,manifest.scope);
  const groups = observedSeries(meta);
  const leagues = new Map(meta.map(m => [m.matchId,m.leagueId]));
  const starts = new Map(hist.maps.map(m => [m.matchId,BigInt(m.startedAtUs)]));
  // Birmingham's earlier header audit covers only a different league in the training window.
  const known = new Map(pinned<{samples:{matchId:string;directoryVersion:string}[]}>(wallachia)
    .samples.map(m => [m.matchId,m.directoryVersion]));
  const periods = windows.map(window => {
    const rows = ledger.rows.filter(t => t.window === window);
    const events = manifest.events.flatMap(e => {
      const targets = rows.filter(t => leagues.get(t.matchId) === e.leagueId);
      if (!targets.length) return [];
      const maps = hist.maps.filter(m => leagues.get(m.matchId) === e.leagueId);
      const {pilots,...counts} = analyzeEventWindow(maps,targets,groups,window);
      return [{leagueId:e.leagueId,providerLeagueId:e.providerLeagueId,name:e.name.trim(),...counts,
        commonWitnessSeries:pilots.map(p => replayPlan(p,known))}];
    });
    const targets = total(events.map(e => e.targets));
    assert.deepEqual(targets,ledger.partitions[window]!.targets,'Split series or missing event');
    const candidates = events.flatMap(e => e.commonWitnessSeries.filter(p => !p.knownBuildConflict)
      .map(p => ({leagueId:e.leagueId,name:e.name,...p,eventCandidates:e.commonWitnessSeries.length})));
    const fallback = candidates.length ? [] : events.flatMap(e => {
      const pilots = twoWitnessPilots(hist.maps.filter(m => leagues.get(m.matchId) === e.leagueId),
        rows.filter(t => leagues.get(t.matchId) === e.leagueId),groups,known);
      return pilots.map(p => ({...p,leagueId:e.leagueId,name:e.name,eventCandidates:pilots.length}));
    });
    const ranked = [...candidates,...fallback].sort((a,b) => a.requiredHeaderIds.length-b.requiredHeaderIds.length ||
      b.eventCandidates-a.eventCandidates || Number(starts.get(a.targetMatchIds[0]!)!-starts.get(b.targetMatchIds[0]!)!) ||
      a.seriesKey.localeCompare(b.seriesKey,'en'));
    return {window,targets,allEventsHistoryBeforePatch:ledger.partitions[window]!.bothBlocksBeforePatch,
      sameEventPairsBeforePatch:total(events.map(e => e.sameEventPairsBeforePatch)),
      commonWitnessSeries:events.reduce((n,e) => n+e.commonWitnessSeries.length,0),
      uniqueHeadersForOneWitnessCandidates:[...new Set(candidates.flatMap(p => p.requiredHeaderIds))].sort(),
      twoWitnessFallback:candidates.length ? null : fallback,
      firstPilot:ranked[0] ?? null,events};
  });
  return {format:'h3-late-pair-coverage-v1',scope:manifest.scope,eventAudit,knownHeaders:wallachia,
    lookbackDays:90,seriesBasis:'all_observed_members_in_frozen_metadata',
    commonWitnessBasis:'at_least_two_targets_and_latest_common_prior_in_same_league',
    firstPilotOrder:['fewest_new_headers','most_common_witness_series_in_event','earliest_first_map','series_key'],
    firstPilotHeaderIds:[...new Set(periods.flatMap(p => p.firstPilot?.requiredHeaderIds ?? []))].sort(),
    periods,replaysFetched:0,trainingPerformed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = build();
  if (process.argv[2] === 'write') writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  else {
    assert.equal(process.argv[2],'verify');
    assert.deepEqual(report,JSON.parse(readFileSync(reportPath,'utf8')));
  }
  for (const {window,targets,sameEventPairsBeforePatch,commonWitnessSeries,firstPilot} of report.periods)
    console.log(JSON.stringify({window,targets,sameEventPairsBeforePatch,commonWitnessSeries,firstPilot}));
}
