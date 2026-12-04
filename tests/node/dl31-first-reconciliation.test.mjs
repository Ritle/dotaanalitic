import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {readDl31FirstReconciliation, reconcileDl31FirstCandidates} from '../../tools/research/reconcile-dl31-first-candidates.mjs';

const firstAt = '2027-01-20T11:00:00.000Z';
const valveAt = '2027-02-02T12:00:00.000Z';
const sharedAt = '2027-02-02T12:00:01.000Z';
const registrationSha256 = sha('synthetic registration');

function proof({format=3,mapIds=[500,501],winners=[11,11],seriesId=200,nodeId=100,completed=true}={}) {
  const teams = {team_id_1:11,team_id_2:22};
  return {
    info:{...teams,series_id:seriesId,series_type:{1:0,2:3,3:1,5:2}[format],match_ids:mapIds},
    node:{...teams,node_id:nodeId,series_id:seriesId,node_type:{1:1,2:4,3:2,5:3}[format],
      has_started:true,is_completed:completed,team_1_wins:winners.filter(x=>x===11).length,
      team_2_wins:winners.filter(x=>x===22).length,
      matches:mapIds.map((match_id,i)=>({match_id,winning_team_id:winners[i],duration:1800}))}
  };
}
function fixture(series=[proof()]) {
  const bytes = Buffer.from(JSON.stringify({info:{league_id:300},
    series_infos:series.map(item=>item.info),
    node_groups:[{nodes:series.map(item=>item.node),node_groups:[]}]}));
  const valve = {format:'dl31-valve-series-archive-v1',registrationSha256,fetchedAt:valveAt,status:200,
    url:'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=300&delay_seconds=0',sha256:sha(bytes)};
  const discovery = {registrationSha256,leagueId:'300',archiveSha256:sha('first archive'),observedAt:firstAt,
    maps:[{matchId:'500',seriesId:'800',status:'candidate'},{matchId:'8000',seriesId:null,status:'requires_scope_review'}]};
  const shared = {observedAt:sharedAt,revisions:[sha('current shared revision')],
    inventory:{mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]}};
  return {bytes,valve,discovery,shared};
}
function run({bytes,valve,discovery,shared}) {
  return reconcileDl31FirstCandidates(discovery,valve,bytes,shared);
}

test('binds distinct series namespaces through an observed native map and retains unbound observations', ()=>{
  const source = fixture(), result = run(source);
  assert.equal(result.series[0].status,'native_membership_confirmed');
  assert.deepEqual(result.series[0].firstArchiveMapIds,['500']);
  assert.deepEqual(result.series[0].mapIds,['500','501']);
  assert.deepEqual(result.series[0].openDotaSeriesIds,['800']);
  assert.deepEqual(result.unmatchedFirstArchiveMapIds,['8000']);
  assert.equal(result.evaluationAllowed,false);
  assert.equal(result.pandaScoreSlotBindingsVerified,false);
  assert.match(result.exposure.inventorySha256,/^[a-f0-9]{64}$/);
});

test('one exposure anywhere in the full series excludes all maps, even outside the first archive', ()=>{
  const source = fixture();
  source.shared.inventory.mapIds.push('501');
  source.shared.inventory.openDotaSeriesIds.push('800');
  const row = run(source).series[0];
  assert.equal(row.status,'excluded_whole_series');
  assert.deepEqual(row.excludedMapIds,['501']);
  assert.deepEqual(row.excludedOpenDotaSeriesIds,['800']);
  assert.deepEqual(row.mapIds,['500','501']);
});

test('requires a finished best-of and accepts a completed two-map draw', ()=>{
  const unplayed = run(fixture([proof({completed:false})])).series[0];
  assert.equal(unplayed.status,'series_review_required');
  assert(unplayed.reasons.includes('SOURCE_NODE_NOT_COMPLETED'));
  const extra = run(fixture([proof({mapIds:[500,501,502],winners:[11,11,22]})])).series[0];
  assert(extra.reasons.includes('SERIES_FORMAT_OR_COMPLETION_UNVERIFIED'));
  const draw = run(fixture([proof({format:2,winners:[11,22]})])).series[0];
  assert.equal(draw.status,'native_membership_confirmed');
});

test('flags ambiguous source membership and refuses mismatched archive or registry evidence', ()=>{
  const source = fixture([proof(),proof({nodeId:101,seriesId:201,mapIds:[501,502]})]);
  assert(run(source).series.every(row=>row.reasons.includes('VALVE_MEMBERSHIP_AMBIGUOUS')));
  source.valve.sha256 = sha('tampering');
  assert.throws(()=>run(source),/dl31_valve_body_sha_mismatch/);
  const future = fixture();
  future.shared.observedAt = firstAt;
  assert.throws(()=>run(future),/dl31_reconciliation_clock_mismatch/);
});

test('reads verified archives from disk and compares only matching provider namespaces', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dl31-reconciliation-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const {valve,bytes,shared} = fixture();
  const response = Buffer.from(JSON.stringify([{match_id:500,series_id:800,leagueid:300,start_time:Date.parse(firstAt)/1000}]));
  const archive = Buffer.from(JSON.stringify({
    format:'dl31-first-archive-v1',registrationSha256,leagueId:'300',endpoint:'/leagues/300/matches',
    operationId:'c746bd9d-9d2f-4ca9-9bfe-d0c7495537e1',
    registeredAt:'2027-01-19T10:00:00.000Z',firstScheduledAt:firstAt,reservedAt:firstAt,observedAt:firstAt,
    httpStatus:200,validationCode:null,bodySha256:sha(response),bodyBytes:response.length
  }));
  const manifest = Buffer.from(JSON.stringify(valve));
  const valvePath = join(dir,'valve.json');
  const valveBody = join(dir,valve.sha256+'.json');
  await Promise.all([
    writeFile(join(dir,'archive.json'),archive),writeFile(join(dir,'response.json'),response),
    writeFile(valvePath,manifest),writeFile(valveBody,bytes)
  ]);
  shared.inventory.pandaScoreMeetingIds.push('800');
  shared.inventory.openDotaSeriesIds.push('200'); // The Valve series ID is not an OpenDota ID.
  const read = () => readDl31FirstReconciliation(dir,sha(archive),valvePath,sha(manifest),shared);
  const result = await read();
  assert.equal(result.series[0].status,'native_membership_confirmed');
  assert.equal(result.valveManifestSha256,sha(manifest));
  shared.inventory.openDotaSeriesIds.push('800');
  assert.equal((await read()).series[0].status,'excluded_whole_series');
  await writeFile(valveBody,Buffer.concat([bytes,Buffer.from(' ')]));
  await assert.rejects(read,/discovery_file_sha_mismatch/);
});
