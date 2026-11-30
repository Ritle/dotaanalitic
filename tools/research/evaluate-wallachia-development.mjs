import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory, resolveIdentity, canonicalContextJson} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {evaluateDevelopment} from './series-development-evaluation.mjs';
import {publicInputs, sha} from './wallachia-prior-replay-inputs.mjs';

const dir = 'docs/evidence/';
async function verifiedFile(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest, path);
  return bytes;
}
const profile = JSON.parse(await verifiedFile(dir + 's3-09-wallachia-profile-elo.json',
  'e71559718585653f53b114662212398a46ee09cac96ddbdf3738486038aec610'));
const {history} = prepareReleaseHistory(JSON.parse(await verifiedFile(profile.inventory.path, profile.inventory.sha256)));
assert.equal(history.syntheticOnly, false);
const {archive} = await publicInputs();
const register = JSON.parse(gunzipSync(await verifiedFile(dir + 's3-09-wallachia-series-registers.json.gz',
  '9a438091827ef04003face2cc5d4fa0119998b410bf10ea6dc6ec8ae8515c0d0')));
const graph = JSON.parse(register.find(x => x.path.endsWith('series-graph.json')).content);
const targetIds = new Set(graph.snapshots.flatMap(s => s.series.flatMap(row => row.match_ids.map(String))));
for (const map of graph.opendota.rows) targetIds.add(map.match_id);
assert(history.maps.every(map => !targetIds.has(map.matchId)), 'target map in Elo history');

const outcomes = JSON.parse(await verifiedFile(dir + 's3-09-wallachia-development-outcomes.json',
  '28f36bf43c39451382b08aef7f6e21b8b473b8a5c2fceb11bddecb56eec1b6a5'));
const results = JSON.parse(outcomes.body).rows;
assert.equal(new Set(results.map(m => m.match_id)).size, results.length);
const eligible = profile.replay.filter(r => r.status === 'ready' && !r.membershipHeld);
assert.equal(eligible.length, 113);
assert.deepEqual(new Set(results.map(m => m.series_id)), new Set(eligible.map(r => r.seriesId)));
const policy = JSON.parse(await readFile('tools/research/series-validation-policy.json'));
const samples = [];
const rematchTargets = [];
const comparisonMode = process.argv[2] === '--rematch-comparison';
const rematchMode = comparisonMode || process.argv[2] === '--rematch-coverage';
const editions = [];

function metrics(samples) {
  const rows = samples.map(s => ({seriesKey:s.id, bestOf:3, status:'ready', input:s.teams,
    result:{status:'ready', features:{eloDifference:s.difference}}}));
  const labels = samples.map(s => ({seriesKey:s.id, ...s.teams, teamAWon:s.teamAWon}));
  return evaluateDevelopment({format:'series-development-dataset-v1', purpose:'development_only',
    independent:false, deployable:false, syntheticOnly:false, rows, labels}, policy.evaluation.bins).byFormat[3].models;
}

for (const edition of graph.snapshots) {
  const bracket = edition.graph.filter(node => node.type === 2 && node.started && node.completed);
  assert.equal(bracket.length, 46);
  const rosterSource = JSON.parse(archive.find(x => x.path.endsWith('opendota-' + edition.edition + '.json')).content);
  const selectedAtUs = String(BigInt(Date.parse(rosterSource.fetchedAt)) * 1000n);
  const subset = [];
  for (const row of eligible.filter(r => r.edition === edition.edition)) {
    const node = bracket.find(node => node.seriesId === row.seriesId);
    const maps = results.filter(m => m.series_id === row.seriesId).sort((a,b) => a.start_time - b.start_time);
    assert.deepEqual(maps.map(m => m.match_id).sort(), node.games.map(g => String(g.id)).sort());
    const first = maps[0];
    const teamIds = node.teams.map(String).sort((a,b) => Number(a) - Number(b));
    assert.equal(new Set(teamIds).size, 2);
    const teams = {teamAId:teamIds[0], teamBId:teamIds[1]};
    const roster = rosterSource.rows.filter(r => r.seriesId === row.seriesId && r.map === first.match_id).sort((a,b) => a.slot-b.slot);
    assert.deepEqual(roster.map(r => r.slot), [0,1,2,3,4,128,129,130,131,132]);
    assert(roster.every(r => r.start === first.start_time));
    const members = roster.map(r => ({accountId:r.account, playerId:resolveIdentity(history.identities,r.account,null).playerId}));
    const cutoff = BigInt(first.start_time) * 1000000n;
    const prior = {...history, maps:history.maps.filter(m => BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
    delete prior.sourceFingerprint;
    const features = createV1FeatureBuilder({...prior,sourceFingerprint:sha(canonicalContextJson(prior))})({
      schemaVersion:1, cutoffAtUs:String(cutoff), targetMatchId:first.match_id,
      teamA:members.slice(0,5), teamB:members.slice(5),
      lineup:{basis:'actual_lineup_reconstructed',source:'opendota_first_observed_map',selectedAtUs,revision:rosterSource.payloadSha256}
    });
    assert.equal(features.status,'ready');
    assert.equal(sha(canonicalContextJson(features.features)),row.eloDigest);
    const difference = first.radiant_team_id === teams.teamAId ? features.features.eloDifference : -features.features.eloDifference;
    if (rematchMode) {
      const native=edition.series.find(s=>String(s.series_id)===row.seriesId);
      assert.equal(native.start_time,first.start_time);
      assert.equal(String(native.match_ids[0]),first.match_id);
      const sides=[members.slice(0,5),members.slice(5)];
      if (first.radiant_team_id!==teams.teamAId) sides.reverse();
      rematchTargets.push({id:row.seriesId,league:edition.edition,firstMap:first.match_id,
        cutoff:String(cutoff),sides,difference});
    }
    const wins = [0,0];
    for (const map of maps) {
      assert.equal(map.leagueid, edition.edition);
      assert(map.duration > 0 && typeof map.radiant_win === 'boolean');
      assert.deepEqual(new Set([map.radiant_team_id,map.dire_team_id]),new Set(teamIds));
      assert(Math.max(...wins)<2, 'map after terminal score');
      const winner = map.radiant_win ? map.radiant_team_id : map.dire_team_id;
      wins[teamIds.indexOf(winner)]++;
    }
    assert(Math.max(...wins)===2 && Math.min(...wins)<2, 'incomplete BO3');
    subset.push({id:row.seriesId,edition:edition.edition,teams,difference,teamAWon:wins[0]===2});
  }
  samples.push(...subset);
  editions.push({edition:edition.edition,played:bracket.length,scored:subset.length,models:metrics(subset)});
}
if (process.argv[2] === '--rematch-coverage') {
  assert(process.argv.length===4,'expected new report path');
  const {writeCoverage}=await import('./bo3-four-rematch-coverage.mjs');
  await writeCoverage(rematchTargets,editions,process.argv[3]);
} else if (comparisonMode || process.argv[2] === '--favourite-calibration') {
  const {reviewFavourites} = await import('./review-series-favourites.mjs');
  const evidence = JSON.parse(await readFile(dir + 's3-09-series-development.json'));
  const dreamLeague = JSON.parse(await verifiedFile(evidence.artifact.path, evidence.artifact.sha256)).result;
  assert(dreamLeague.purpose === 'development_only' && dreamLeague.independent === false && dreamLeague.syntheticOnly === false);
  const labels = new Map(dreamLeague.labels.map(label => [label.seriesKey, label]));
  assert.equal(labels.size,dreamLeague.labels.length);
  const observations = dreamLeague.rows.filter(row => row.bestOf === 3 && row.status === 'ready').map(row => {
    const label = labels.get(row.seriesKey);
    assert(row.input.teamAId === label.teamAId && row.input.teamBId === label.teamBId);
    const id=row.seriesKey.replace(/^opendota:/,'');
    if (comparisonMode) {
      const t=row.input;
      assert.deepEqual(t.mapIds.toSorted(),label.mapIds.toSorted());
      rematchTargets.push({id,league:'17765',firstMap:t.firstMapId,cutoff:t.cutoffAtUs,
        sides:[t.teamA,t.teamB],difference:row.result.features.eloDifference});
    }
    return {id,edition:comparisonMode?'17765':'DL25',difference:row.result.features.eloDifference,teamAWon:label.teamAWon};
  });
  assert.equal(observations.length,28);
  const scored=[...samples,...observations];
  if (comparisonMode) {
    assert(process.argv.length===4,'expected new report path');
    const {writeComparison}=await import('./bo3-four-rematch-comparison.mjs');
    await writeComparison(rematchTargets,scored,evidence.artifact,process.argv[3]);
  } else {
    console.log(JSON.stringify(reviewFavourites(scored),null,2));
  }
} else {
  assert.equal(process.argv.length,2,'Unknown evaluation option');
  console.log(JSON.stringify({format:'wallachia-bo3-development-v1',purpose:'development_only',independent:false,deployable:false,inventory:profile.inventory,
    sourceFetchedAt:outcomes.fetchedAt,editions,pooled:{played:editions.reduce((n,e)=>n+e.played,0),scored:samples.length,models:metrics(samples)}},null,2));
}
