// Register or replay the conditional historical BO3 cohort without loading target outcomes.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {link, readFile, readdir, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {canonicalContextJson, prepareReleaseHistory, resolveIdentity} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';

const mode = process.argv[2];
assert(['register','verify'].includes(mode) && process.argv.length === 3, 'use register or verify');
const evidence = 'docs/evidence/';
const output = evidence+'s3-09-wallachia-bo3-registration.json';
const sha = data => createHash('sha256').update(data).digest('hex');
const sources = {};
async function bytes(path, expected) {
  const data = await readFile(path);
  const digest = sha(data);
  if (expected) assert.equal(digest,expected,path);
  sources[path] = digest;
  return data;
}
const json = async (path, expected) => JSON.parse(await bytes(path,expected));
async function captures(path, expected) {
  const rows = JSON.parse(gunzipSync(await bytes(path,expected)));
  assert.equal(new Set(rows.map(r=>r.path)).size,rows.length);
  return new Map(rows.map(r=>{
    assert.equal(sha(r.content),r.sha256);
    return [r.path,JSON.parse(r.content)];
  }));
}
const policy = await json('tools/research/series-validation-policy.json');
const manifestPath = evidence+'s3-09-bo3-candidate-manifest.json';
const candidate = await json(manifestPath,'5d31f20f03bf2cd1e6802f990e54ee3bc8f6cebaddfffb324cdc000a22043afb');
execFileSync(process.execPath,['tools/research/series-candidate-manifest.mjs','verify',manifestPath,sources[manifestPath]]);
assert.deepEqual(candidate.candidate,policy.candidate);
const cohort = await json(evidence+'s3-09-wallachia-archive-cohort.json');
const replay = JSON.parse(execFileSync('python',['tools/research/review-wallachia-archive-return.py']));
assert.deepEqual(replay,cohort);
assert(cohort.listedArchivesAccountedFor && cohort.targetSeriesScored===0);
const coverage = await json(evidence+'s3-09-wallachia-profile-elo.json');
const screen = await json(evidence+'s3-09-wallachia-bo3-input-screen.json');
const inputs = await captures(evidence+'s3-09-wallachia-public-inputs.json.gz','eabf0361d8183fd9969e9b05bd950350292965dd6deb4565fbb6912dc4185e0e');
const registers = await captures(evidence+'s3-09-wallachia-series-registers.json.gz','9a438091827ef04003face2cc5d4fa0119998b410bf10ea6dc6ec8ae8515c0d0');
const graph = registers.get('.tools/s309-wallachia-series-graph.json');
const panda = registers.get('.tools/s309-wallachia-edition-registers.json');
const mapRows = new Map(graph.opendota.rows.map(r=>[r.match_id,r]));
assert.equal(mapRows.size,graph.opendota.rows.length);
const floor = await json('.tools/s304-dl30-exposure-ids-r2.json','d59ce0535a1a522b7ba517d62bd85a6fa7059b6d6a465359892718ba7c46b8d7');
const old = await json(evidence+'s3-09-series-exposure-review-r3.json','86cee1b6ad83ab110f7f0bd4f3f4b898ff92057303601e4b5a424219d52a7b18');
const archive = (await json(old.archive.path,old.archive.sha256)).result.ledger;
const workingRef = screen.sources.find(r=>r.path.endsWith('/s309-wallachia-local-inventory-r1.json'));
const working = await json(workingRef.path,workingRef.sha256);
const exposedMaps = new Set([...floor.mapIds,...old.mapIds,...archive.mapIds,...working.source.candidates.map(m=>m.matchId)]);
const exposedSeries = new Set([...floor.canonicalSeriesKeys,...old.seriesKeys,...archive.canonicalSeriesKeys]);
const blast = await json(evidence+'s3-09-blast-nov20-results.json');
for (const row of blast.completed) exposedSeries.add(JSON.stringify(['pandascore',row.id]));
for (const edition of panda) for (const row of edition.rows.filter(r=>r.format===3)) {
  assert(!exposedSeries.has(JSON.stringify(['pandascore',row.id])), 'PandaScore exposure needs series reconciliation');
}
const historyExport = await json(coverage.inventory.path,coverage.inventory.sha256);
const {history} = prepareReleaseHistory(historyExport);
assert(!history.syntheticOnly && history.maps.every(m=>!mapRows.has(m.matchId)), 'target map in warmup');
const ownerScope = 'В ответ на вопрос об отдельных сохранениях результатов, прогнозов и выгрузок PGL Wallachia 3–5 вне проверенных папок, резервных копий и Git владелец сообщил 20 ноября 2026 года: «эти турниры не сохранялись нигде».';
const rows = [];
const allMapIds = new Set();
for (const tournament of graph.snapshots) {
  const edition = tournament.edition;
  const selected = new Set(cohort.editions[edition].seriesIds);
  const capture = inputs.get('.tools/s309-wallachia-opendota-'+edition+'.json');
  const eligibility = screen.editions.find(e=>e.edition===edition).rows;
  const nodes = tournament.graph.filter(n=>n.type===2 && n.started && n.completed);
  assert.equal(nodes.length,cohort.editions[edition].denominator);
  for (const n of nodes) {
    const seriesId=n.seriesId;
    const prior=eligibility.find(r=>r.seriesId===seriesId);
    const coverageRow=coverage.replay.find(r=>r.edition===edition && r.seriesId===seriesId);
    const mapIds=n.games.map(g=>g.id);
    for (const id of mapIds) {assert(!allMapIds.has(id),'duplicate map'); allMapIds.add(id);}
    const row={edition,seriesId,mapIds,included:selected.has(seriesId)};
    if (!row.included) {
      const reasons=[...(prior?.issues??[]),...(coverageRow?.reasons??[])];
      if (prior?.overlap) reasons.push('PRIOR_EXPOSURE');
      if (coverageRow?.membershipHeld) reasons.push('MEMBERSHIP_UNRESOLVED');
      if (cohort.heldReadySeries.includes(seriesId)) reasons.push('PRIOR_USE_UNRESOLVED');
      assert(reasons.length,'unexplained exclusion: '+seriesId);
      rows.push({...row,reasons});
      continue;
    }
    assert(coverageRow.status==='ready' && !coverageRow.membershipHeld && !prior.overlap && !prior.issues.length);
    assert(!exposedSeries.has(JSON.stringify(['opendota',seriesId])) && mapIds.every(id=>!exposedMaps.has(id)));
    assert([2,3].includes(mapIds.length));
    const maps=mapIds.map(id=>mapRows.get(id)).sort((a,b)=>a.start_time-b.start_time);
    const first=maps[0];
    const teams=n.teams.map(String).sort((a,b)=>Number(a)-Number(b));
    assert.equal(new Set(teams).size,2);
    assert(maps.every(m=>m.leagueid===edition && m.series_id===seriesId &&
      m.radiant_team_id!==m.dire_team_id && [m.radiant_team_id,m.dire_team_id].every(t=>teams.includes(t))));
    assert.equal(first.match_id,prior.observedFirstMap);
    assert(first.start_time>=Date.parse('2025-03-08T00:00:00Z')/1000 && maps.at(-1).start_time<Date.parse('2025-06-30T00:00:00Z')/1000);
    const lineup=capture.rows.filter(r=>r.map===first.match_id && r.seriesId===seriesId).sort((a,b)=>a.slot-b.slot);
    assert.deepEqual(lineup.map(r=>r.slot),[0,1,2,3,4,128,129,130,131,132]);
    assert(lineup.every(r=>r.start===first.start_time));
    const cutoff=BigInt(first.start_time)*1000000n;
    const players=lineup.map(r=>({accountId:r.account,playerId:resolveIdentity(history.identities,r.account,null).playerId}));
    assert(players.every(p=>p.playerId) && new Set(players.map(p=>p.playerId)).size===10);
    const body={...history,maps:history.maps.filter(m=>BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
    delete body.sourceFingerprint;
    const build=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))});
    const scenario={schemaVersion:1,cutoffAtUs:String(cutoff),targetMatchId:first.match_id,teamA:players.slice(0,5),teamB:players.slice(5),
      lineup:{basis:'actual_lineup_reconstructed',source:'opendota_first_observed_map',
        selectedAtUs:String(BigInt(Date.parse(capture.fetchedAt))*1000n),revision:capture.payloadSha256}};
    const radiant=build(scenario);
    assert.equal(radiant.fingerprint,coverageRow.featureSha256);
    assert.equal(sha(canonicalContextJson(radiant.features)),coverageRow.eloDigest);
    const oriented=first.radiant_team_id===teams[0]?scenario:{...scenario,teamA:scenario.teamB,teamB:scenario.teamA};
    const feature=oriented===scenario?radiant:build(oriented);
    assert.equal(feature.status,'ready');
    assert.equal(Math.abs(feature.features.eloDifference),Math.abs(radiant.features.eloDifference));
    rows.push({...row,cutoffAt:new Date(first.start_time*1000).toISOString(),bracketActualAt:new Date(n.actualTime*1000).toISOString(),
      teamAId:teams[0],teamBId:teams[1],scenario:oriented,
      featureSha256:feature.fingerprint,eloDifference:feature.features.eloDifference});
  }
}
const included=rows.filter(r=>r.included);
assert.equal(rows.length,138);
assert.equal(new Set(rows.map(r=>r.seriesId)).size,138);
assert.equal(included.length,111);
assert(included.length/rows.length>=policy.evaluation.minimumCoverage && included.length>=policy.evaluation.minimumSeriesPerFormat);
assert.equal(included.reduce((sum,r)=>sum+r.mapIds.length,0),270);
// Pin the runtime used for normalization in addition to the model's existing executable manifest.
async function pinJs(dir) {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const path=dir+'/'+entry.name;
    if (entry.isDirectory()) await pinJs(path);
    else if (entry.name.endsWith('.js')) await bytes(path);
  }
}
await pinJs('packages/db/dist');
for (const path of ['tools/research/register-wallachia-bo3.mjs','tools/research/review-wallachia-archive-return.py',
  'tools/research/wallachia_receipt_review.py','tools/research/wallachia_archive_local.py',
  evidence+'s3-09-wallachia-archive-counterparts.json',evidence+'s3-09-wallachia-returned-field-review.json',
  evidence+'s3-09-wallachia-git-exposure.json',evidence+'s3-09-wallachia-reports-exposure.json']) await bytes(path);
const previous=mode==='verify'?JSON.parse(await readFile(output)):null;
const registeredAt=previous?.registeredAt??new Date().toISOString();
assert.equal(new Date(registeredAt).toISOString(),registeredAt);
const registered={format:'wallachia-historical-bo3-registration-v1',status:'registered',registeredAt,
  window:{from:'2025-03-08T00:00:00.000Z',untilExclusive:'2025-06-30T00:00:00.000Z',editionIds:['17891','18058','18358'],bestOf:3},
  assessment:{earliestAt:registeredAt,attempts:1,grace:'All edition windows and a 72-hour result grace ended before registration.',
    missing:'retain original denominator; no replacements; unresolved labels reported as missing',rules:policy.evaluation},
  candidateManifestSha256:sources[manifestPath],datasetPolicy:policy.dataset,
  exposure:{basis:ownerScope,scope:'reviewed project sources, Git, working database, old-PC files and backup inventories; unresolved meetings excluded',
    mapCount:exposedMaps.size,seriesKeyCount:exposedSeries.size,heldSeries:cohort.heldReadySeries,
    inventorySha256:sha(canonicalContextJson({mapIds:[...exposedMaps].sort(),seriesKeys:[...exposedSeries].sort(),held:cohort.heldReadySeries}))},
  denominator:rows.length,included:included.length,targetLabelsOpened:0,prospective:false,activationAllowed:false,
  sources:Object.fromEntries(Object.entries(sources).sort(([a],[b])=>a<b?-1:1)),rows};
if (previous) assert.deepEqual(registered,previous,'registration replay mismatch');
else {
  const temporary=join(dirname(output),randomUUID()+'.tmp');
  try {
    await writeFile(temporary,JSON.stringify(registered,null,2)+'\n',{flag:'wx',flush:true});
    await link(temporary,output);
  } finally {await unlink(temporary).catch(e=>{if(e.code!=='ENOENT') throw e;});}
}
console.log(JSON.stringify({status:mode,registeredAt,series:included.length,denominator:rows.length,sha256:sha(await readFile(output))}));
