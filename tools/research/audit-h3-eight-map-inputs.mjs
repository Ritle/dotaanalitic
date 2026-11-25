import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {createDraftHeroContextFeatureBuilder, prepareDraftHeroHistory, summarizeDraftHeroHistory,
  DRAFT_HERO_CONTEXT_POLICY} from './draft-hero-context-feature.mts';
import {buildDraftHeroCatalogue, createDraftHeroProfileBuilder, describeProfileDeltas,
  DRAFT_HERO_PROFILE_FEATURE_ORDER} from './draft-hero-profiles.mts';

const evidence = 'docs/evidence/s3-04-h3-';
const inputs = {};
function pinned(path, digest) {
  const bytes = readFileSync(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, path);
  inputs[path] = digest;
  return JSON.parse(bytes);
}
function indexed(rows) {
  const result = new Map(rows.map(row => [row.matchId, row]));
  assert.equal(result.size, rows.length, 'duplicate match ID');
  return result;
}

const birmingham = pinned(evidence+'birmingham-clocks.json','eb532dc1ed35ebe9adccb72116b21a22769a06bca180ad8aed863e2117e452f3');
const dream = pinned(evidence+'dreamleague-6790-clocks.json','89f6f55d71abb21d4480c30f2a861fb2b11f56dcd89cf4b8c0baf110d5356d1d');
const ewc = pinned(evidence+'ewc-provider-clocks.json','fec35a3fb9c9431e99064ca3abaca4e243ec19fbecdd2fa50eef09d48d0759b5');
const clientEwc = pinned(evidence+'ewc-client-values.json','a108b4f4246aac2de35d0cfeccf532b61221bda576f7593be0b920c7a8bd0f24');
const wall = pinned(evidence+'three-pilot-clocks.json','1d05f5a6c1d1b9b3be11534cc1ed04e2c80a0a9d2450572e197935f17269dd7a').windows.development_test;
const wallBuild = pinned(evidence+'late-pilot-builds.json','01cd1bb811a83b886526f531de1b090631fa69460a8b07acd3c3af1be758f2ab').periods.development_test;
const history = pinned('.tools/s3-04-h3-kill-history-r2.json','3f7e05b7f05eae22f605971de1dfe978e7c87f414d4d71426c0e55bcffbd5e1d');
const h2 = pinned('.tools/s304-hero-dataset-r1/dataset.json','51d07fc0531a07f004a41598f195efd31b1222a25b663f1a8f78af74f8a8856a');
const clientPlan = pinned(evidence+'profile-comparison-plan.json','dba52bc4f361ea33e024972020d9e5f029bb0ecbc2c3db29a0690eeece775513');
const refs = pinned('.tools/h3-sept-pilot-refs.json','28ce0fd8083e37b72a007c669d2ed487f261648466e84173bbf31e71d1059f80');
const catalogues = new Map();
for (const [revision, path, sha256, observedAt] of [
  ['0c16f00b08b7c7eff36c898ebad2dcb6d957aae2','.tools/h3-eight-catalogue-0c16f00b.json','a975b2272938b732b27a7c53c526bfcdf8377d68859457cd33b47a4d993bbb3a','2026-11-25T13:35:18.510Z'],
  ['37eff36be952e536d0c370712fa6be8ccc287ccd','.tools/h3-sept-pilot-37eff36be952e536d0c370712fa6be8ccc287ccd.json','7aad66fa9196ce684edd0c43cf0f62413eb00f84a4eb15febc5c97a110ed7a88','2026-11-23T17:33:54.385Z'],
  ['bf193a550f778dec35debf4d71d05a86bebcc418','.tools/h3-sept-pilot-bf193a550f778dec35debf4d71d05a86bebcc418.json','520a3ae33260593f54d5d749a92022d7d5af0ed60d8bebec8e81ff7eb12104ad','2026-11-23T17:33:54.314Z'],
]) {
  const source = {provider:'opendota-dotaconstants', revision, sha256, observedAt,
    revisionPublishedAt:refs.find(r => r.sha === revision).commit.committer.date,
    url:'https://raw.githubusercontent.com/odota/dotaconstants/'+revision+'/build/heroes.json'};
  catalogues.set(revision, createDraftHeroProfileBuilder(buildDraftHeroCatalogue(pinned(path, sha256), source)));
}

const allMaps = indexed(history.maps), baselines = indexed(h2.rows), clientRows = indexed(clientPlan.maps);
assert(!history.syntheticOnly && !h2.independentTest && !h2.syntheticOnly);
const order = {h2:clientPlan.featureOrder.slice(0,2),context:DRAFT_HERO_CONTEXT_POLICY.featureOrder,profiles:DRAFT_HERO_PROFILE_FEATURE_ORDER};
assert.deepEqual(order.h2,['eloLogit','observedHeroPracticeLog90Delta']);
assert.deepEqual(clientEwc.deltaOrder,order.profiles);
assert(refs.every((r,i)=>!i || Date.parse(refs[i-1].commit.committer.date)>Date.parse(r.commit.committer.date)));
const pilot = birmingham.series.find(s => s.seriesId === '1078185');
const cohorts = [
  ['train',pilot,'withReplacements',{...birmingham.historicalClocks,...birmingham.replacements.clocks},birmingham.serverBuild],
  ['validation',dream,'afterClockFilter',dream.clocks,dream.headers[dream.targets[0].afterClockFilter.historyIds[0]].serverBuild],
  ['calibration',ewc,'withReplacement',ewc.clocks,ewc.replay.serverBuild],
  ['development_test',wall,'originalAfterClockFilter',wall.clocks,wallBuild.targets[0].serverBuild],
];
const rows = [];
for (const [split, series, field, clocks, serverBuild] of cohorts) {
  const targetIds = series.targets.map(t => t.matchId).sort();
  assert.equal(targetIds.length, 2);
  assert.deepEqual(history.maps.filter(m => m.seriesId === series.seriesId).map(m => m.matchId).sort(), targetIds);
  for (const entry of series.targets) {
    const t = allMaps.get(entry.matchId), baseline = baselines.get(t.matchId), client = clientRows.get(t.matchId);
    assert(baseline.pairedEligible && baseline.nominalWindow === split && baseline.seriesKey === JSON.stringify(['opendota',series.seriesId]));
    const cutoff = BigInt(t.startedAtUs);
    assert.equal(cutoff, BigInt(Date.parse(baseline.startedAt))*1000n);
    assert.equal(cutoff, BigInt(entry.cutoffAtUs));
    assert(['dire','radiant'].includes(baseline.teamASide));
    const players = [...t.players].sort((a,b) => a.slot-b.slot);
    assert.deepEqual(players.map(p=>p.slot), [0,1,2,3,4,128,129,130,131,132]);
    assert.equal(new Set(players.map(p=>p.heroId)).size, 10);
    const aRadiant = baseline.teamASide === 'radiant';
    const five = radiant => players.filter(p => (p.slot < 128) === radiant).map(p=>p.heroId).sort((a,b)=>a-b);
    const draft = {canonicalPatchId:t.canonicalPatchId, cutoffAtUs:t.startedAtUs, teamA:five(aRadiant), teamB:five(!aRadiant)};
    const selected = entry[field];
    assert(selected.covered && selected.historyIds.length && new Set(selected.historyIds).size === selected.historyIds.length);
    const priors = selected.historyIds.map(id => {
      const m = allMaps.get(id), c = clocks[id];
      assert(m.isPro && m.seriesId && m.seriesId !== series.seriesId && id !== t.matchId);
      assert(BigInt(m.completedAtUs) < cutoff && BigInt(m.startedAtUs) >= cutoff-90n*86400000000n);
      assert([c.parsedDateTime,c.statsDateTime].every(v => Number.isSafeInteger(v) && BigInt(v)*1000000n < cutoff));
      return m;
    });
    const input = {...history, maps:priors};
    const diag = summarizeDraftHeroHistory(prepareDraftHeroHistory(input).maps,draft.teamA,draft.teamB);
    assert.equal(diag.coverage.alliesA, aRadiant ? selected.pairs.radiantAlly : selected.pairs.direAlly);
    assert.equal(diag.coverage.alliesB, aRadiant ? selected.pairs.direAlly : selected.pairs.radiantAlly);
    assert.equal(diag.coverage.enemies, selected.pairs.opposing);
    const strict = createDraftHeroContextFeatureBuilder(input)({...draft, availability:'verified_as_of',
      targetMatchId:t.matchId, targetSeriesId:t.seriesId});
    const revision = refs.find(r => BigInt(Date.parse(r.commit.committer.date))*1000n < cutoff).sha;
    const profile = catalogues.get(revision)(draft);
    const archiveDeltas = describeProfileDeltas(profile.teamA,profile.teamB);
    assert.equal(client.teamASide,baseline.teamASide);
    assert.equal(client.startedAt,baseline.startedAt);
    assert.equal(client.seriesKey,baseline.seriesKey);
    assert.deepEqual(client.inputs.slice(0,2), [baseline.inputs.eloLogit,baseline.inputs.observedHeroPracticeLog90Delta]);
    const clientStats = {meanAttackRangeDelta:client.inputs[3]*100,meanMoveSpeedDelta:client.inputs[2]*10};
    if (series.seriesId === ewc.seriesId) {
      const proof = clientEwc.maps.find(m => m.matchId === t.matchId);
      assert.equal(proof.cutoffAtUs,t.startedAtUs);
      assert.deepEqual([...proof.radiant].sort((a,b)=>a-b),five(true));
      assert.deepEqual([...proof.dire].sort((a,b)=>a-b),five(false));
      const deltas = proof.byBuild[serverBuild].radiantMinusDire;
      for (const [i,key] of order.profiles.entries()) {
        const v = aRadiant || deltas[i] === 0 ? deltas[i] : -deltas[i];
        if (Object.hasOwn(clientStats,key)) assert.equal(clientStats[key],v);
        clientStats[key] = v;
      }
    }
    assert.deepEqual(Object.keys(baseline.inputs).sort(),[...order.h2].sort());
    assert.deepEqual(Object.keys(diag.features), order.context);
    if (archiveDeltas) assert.deepEqual(Object.keys(archiveDeltas), order.profiles);
    rows.push({matchId:t.matchId, seriesId:t.seriesId, split, startedAt:baseline.startedAt, teamASide:baseline.teamASide,
      serverBuild, canonicalPatchId:t.canonicalPatchId, targetDraftVerifiedAsOf:false,
      h2:{features:baseline.inputs, eloSnapshotSha256:baseline.eloSnapshotSha256, practiceSnapshotSha256:baseline.practiceSnapshotSha256,
        availability:'reconstructed_development'},
      context:{historyIds:selected.historyIds, maps:priors.length, mapsWithKnownAt:priors.filter(m=>m.knownAtUs!==null).length,
        mapsFetchedBeforeCutoff:priors.filter(m=>BigInt(m.fetchedAtUs)<cutoff).length,
        coverage:diag.coverage, sameBuildDiagnostic:diag.features, strictFeatures:strict.features, strictReasons:strict.reasons},
      profiles:{source:profile.source, archivalDeltas:archiveDeltas, clientRevision:client.clientRevision, clientDeltas:clientStats,
        strictFeatures:profile.features, strictReasons:profile.reasons}});
  }
}
assert.equal(new Set(rows.map(r=>r.matchId)).size,8);
const finite = values => values && Object.values(values).every(Number.isFinite);
const complete = rows.filter(r => finite(r.h2.features) && finite(r.context.sameBuildDiagnostic) && finite(r.profiles.archivalDeltas));
const report = {format:'h3-eight-map-input-audit-v1', inputs, scope:'previously_exposed_development_only',
  featureOrder:order,
  summary:{retrospectiveCompleteMaps:complete.length, retrospectiveCompleteSeries:cohorts.filter(([,s])=>
    s.targets.every(t=>complete.some(r=>r.matchId===t.matchId))).length,
    strictCompleteMaps:rows.filter(r=>r.targetDraftVerifiedAsOf && finite(r.context.strictFeatures) && finite(r.profiles.strictFeatures)).length},
  rows, trainingPerformed:false, scoringPerformed:false, deployable:false};
const path = evidence+'eight-map-inputs.json';
if (process.argv[2] === 'write') writeFileSync(path, JSON.stringify(report,null,2)+'\n',{flag:'wx'});
else if (process.argv[2] === 'verify') assert.deepEqual(report,JSON.parse(readFileSync(path)));
else throw Error('Use write or verify');
console.log(JSON.stringify(report.summary));
