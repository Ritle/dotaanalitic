import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {captureSyntheticDetails} from '../fixtures/dl31-detail-capture.mjs';
import {draftDl31SeriesRegister} from '../../tools/research/prepare-dl31-series-register-draft.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {reconcileDl31FinalSlots} from '../../tools/research/reconcile-dl31-final-slots.mjs';
import {prepareDl31EvaluationScope} from '../../tools/research/prepare-dl31-evaluation-scope.mjs';
import {swissFinalPageUrl} from '../../tools/research/review-dl30-swiss-played-maps.mjs';

const firstScheduledAt = '2027-01-20T09:00:00.000Z';
const scheduleCheckedAt = '2027-01-18T09:00:00.000Z';
const fetchedAt = '2027-02-02T03:00:00.000Z';
const observedAt = '2027-02-02T04:00:00.000Z';
const receiptSha256 = sha('synthetic registration');
const emptyInventory = ()=>({mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]});

function fixture() {
  const slots = [{slot:'Group A / 1',matchId:'41',teamsPending:false},{slot:'Final',matchId:'42',teamsPending:true}];
  const matchInfo = [
    {matchId:'41',stageId:'701',bestOf:2,teamIds:['11','22']},
    {matchId:'42',stageId:'702',bestOf:5,teamIds:[]}
  ];
  const inventory = emptyInventory();
  const registration = {receiptSha256,registeredAt:'2027-01-18T12:00:00.000Z',inventory,
    evidence:{format:'dl31-owner-review-v2',firstScheduledAt,scheduleCheckedAt,pandaScoreEditionId:'700',
      openDotaLeagueId:'900',plannedSeries:2,slots,exclusionUnionSha256:sha(JSON.stringify(inventory))}};
  const report = {checkedAt:scheduleCheckedAt,sources:{editions:{ids:['700']},opendota:{ids:['900']}},
    schedule:{status:'schedule_fixtures_pending',firstScheduledAt,plannedSeries:2,stages:[{id:'701'},{id:'702'}],
      series:matchInfo,fixtureComparison:{slots:matchInfo.map((row,i)=>({...row,slot:slots[i].slot,
        status:i?'organizer_teams_pending':'matched',candidateIds:[row.matchId]}))}}};
  const shared = {observedAt,revisions:[sha('current registry')],inventory:emptyInventory()};
  const native = {registrationSha256:receiptSha256,leagueId:'900',valveObservedAt:fetchedAt,
    exposure:{observedAt,revisions:shared.revisions,inventorySha256:sha(JSON.stringify(shared.inventory))},unmatchedFirstArchiveMapIds:[],
    series:[{valveNodeId:'555',bestOf:2,mapIds:['500','501'],openDotaSeriesIds:['800'],reasons:[]}]};
  const base = {serie_id:700,league_id:4125,videogame:{slug:'dota-2'},name:null,match_type:'best_of',
    opponents:[11,22].map(id=>({type:'Team',opponent:{id,name:null}}))};
  const group = {...base,id:41,tournament_id:701,number_of_games:2,status:'finished',forfeit:false,
    games:[0,1].map(i=>({id:900+i,match_id:41,position:1+i,status:'finished',finished:true,forfeit:false,
      begin_at:new Date(Date.parse(firstScheduledAt)+i*3600000).toISOString(),
      end_at:new Date(Date.parse(firstScheduledAt)+i*3600000+1800000).toISOString(),
      winner:{id:i?22:11,type:'Team'},dota_match_id:500+i}))};
  const final = {...base,id:42,tournament_id:702,number_of_games:5,status:'canceled',forfeit:true,games:[]};
  return {registration,report,native,shared,bodies:new Map([['701',[group]],['702',[final]]])};
}

function finalArchive(source) {
  const content = new Map();
  const pages = [...source.bodies].map(([stageId,rows])=>{
    const bytes = Buffer.from(JSON.stringify(rows));
    const bodySha256 = sha(bytes);
    content.set(bodySha256,bytes);
    return {stageId,httpStatus:200,url:swissFinalPageUrl(stageId,1).href,page:1,perPage:100,total:rows.length,
      hasNext:false,fetchedAt,bodySha256};
  });
  return {manifest:{format:'dl31-panda-final-pages-v1',receiptSha256,pages},read:digest=>content.get(digest)};
}

function run(source,archive=finalArchive(source)) {
  return reconcileDl31FinalSlots(source.registration,source.report,source.native,source.shared,archive.manifest,archive.read);
}

test('a series already underway at registration blocks the denominator even when game one started later',async()=>{
  const source=fixture();
  source.registration.registeredAt='2027-01-20T08:59:59.999Z';
  const meeting=source.bodies.get('701')[0];
  for (const start of ['2027-01-20T08:59:59Z',source.registration.registeredAt]) {
    meeting.begin_at=start;
    const report=await run(source);
    assert.equal(report.denominatorVerified,false);
    assert(report.slots[0].reasons.includes('PANDASCORE_SERIES_START_CONFLICT'));
  }
  meeting.begin_at=firstScheduledAt;
  assert.equal((await run(source)).denominatorVerified,true);
});

test('binds a registered BO2 and includes an administrative final with explicit zero played maps',async ()=>{
  const result = await run(fixture());
  assert.equal(result.denominatorVerified,true);
  assert.equal(result.playedMapCount,2);
  const pinnedReport = {...result,firstArchiveSha256:sha('first'),
    valveManifestSha256:sha('valve'),scheduleSha256:sha('schedule'),finalManifestSha256:sha('final')};
  const scope = prepareDl31EvaluationScope(pinnedReport,sha(JSON.stringify(pinnedReport)));
  assert.deepEqual(scope.playedMapIds,['500','501']);
  assert.equal(scope.series[1].technicalNoMaps,true);
  assert.equal(result.evaluationAllowed,false);
  assert.deepEqual(result.slots.map(slot=>slot.status),['bound_native_series','technical_no_maps']);
  assert.deepEqual(result.slots[0].mapIds,['500','501']);
  assert.deepEqual(result.slots[0].pandaMapTimes.map(row=>[row.mapId,row.completedAt]),[
    ['500','2027-01-20T09:30:00.000Z'],['501','2027-01-20T10:30:00.000Z']]);
  assert(!JSON.stringify(result).includes('winner'));
});

async function registerSources() {
  const source=fixture();
  source.registration.inventory.mapIds.push('501');
  source.registration.evidence.exclusionUnionSha256=sha(JSON.stringify(source.registration.inventory));
  const report={...await run(source),firstArchiveSha256:sha('first'),
    valveManifestSha256:sha('valve'),scheduleSha256:sha('schedule'),finalManifestSha256:sha('final')};
  const scope=prepareDl31EvaluationScope(report,sha(JSON.stringify(report)));
  const details=new Map(report.slots[0].pandaMapTimes.map(({mapId,startedAt,completedAt})=>
    [mapId,{detailSeriesId:'800',startedAt,completedAt,openDotaFetchedAt:observedAt,detailReceiptSha256:sha(mapId)}]));
  return {report,scope,details};
}

test('draft distinguishes missing clocks, conflicting IDs, overlapping maps and IDs reused between slots',async()=>{
  const {scope,details}=await registerSources();
  const draft=()=>draftDl31SeriesRegister(scope,details,sha('manifest'),true);
  assert.deepEqual(draft().slots[0].reasons,[]);
  delete scope.series[0].pandaMapTimes; // An earlier pinned report.
  details.get('501').detailSeriesId=null;
  assert.deepEqual(draft().slots[0].reasons,['PANDASCORE_TIMES_UNAVAILABLE','DETAIL_SERIES_ID_MISSING']);
  assert.equal(draft().slots[0].nativeSeriesId,null);
  details.get('501').detailSeriesId='801';
  details.get('501').startedAt=details.get('500').startedAt;
  scope.series.push({...scope.series[0],slot:'additional',pandaScoreMeetingId:'43',valveNodeId:'556',seriesKey:null,mapIds:['502']});
  details.set('502',{...details.get('500'),detailSeriesId:'801'});
  const rows=draft().slots;
  assert(rows[0].reasons.includes('SERIES_ID_CONFLICT'));
  assert(rows[0].reasons.includes('DETAIL_MAP_ORDER_CONFLICT'));
  assert.equal(rows[0].completedAt,null);
  for (const index of [0,2]) {
    assert(rows[index].reasons.includes('SERIES_ID_USED_IN_MULTIPLE_SLOTS'));
    assert.equal(rows[index].nativeSeriesId,null);
  }
});

test('rejects duplicated or transposed clocks from a slot report before they can be assigned to maps',async()=>{
  const {report,scope}=await registerSources();
  const times=report.slots[0].pandaMapTimes;
  times[1].mapId=times[0].mapId;
  assert.throws(()=>prepareDl31EvaluationScope(report,scope.reportSha256),/panda_clock_map_mismatch/);
  times[1].mapId=report.slots[0].mapIds[1];
  times[1].startedAt=times[0].startedAt;
  assert.throws(()=>prepareDl31EvaluationScope(report,scope.reportSha256),/panda_clock_order_invalid/);
});

test('owner decision binds the draft bytes, review time and exactly the maps using OpenDota clocks',async()=>{
  const {reviewDl31Register}=await import('../../tools/research/review-dl31-series-register.mjs');
  const {scope,details}=await registerSources();
  details.get('501').completedAt='2027-01-20T10:30:30.000Z';
  const draft=draftDl31SeriesRegister(scope,details,sha('manifest'),true);
  const pin=sha(JSON.stringify(draft,null,2)+'\n');
  const decision={format:'dl31-series-register-owner-decision-v1',decision:'approve_for_enrollment',
    syntheticOnly:true,draftSha256:pin,reviewedAt:observedAt,useOpenDotaTimesForMapIds:['501']};
  const run=(change={},data=draft)=>reviewDl31Register(data,observedAt,{...decision,...change},sha('decision'));
  const register=run(),native=JSON.parse(register.rawBody);
  assert.deepEqual(native.series,[{nativeSeriesId:'800',state:'finished',mapIds:['500','501'],completedAt:details.get('501').completedAt}]);
  assert(register.evidenceRef.includes(pin));
  assert.throws(()=>run({decision:'pending'}));
  assert.throws(()=>run({syntheticOnly:false}),/review_scope_mismatch/);
  assert.throws(()=>run({draftSha256:sha('changed')}),/draft_replay_mismatch/);
  assert.throws(()=>run({reviewedAt:'2027-02-02T03:00:00.000Z'}),/review_before_sources/);
  for (const ids of [[],['500'],['501','501']]) assert.throws(()=>run({useOpenDotaTimesForMapIds:ids}),/clock_decision_mismatch/);
  details.get('501').detailSeriesId='801';
  const conflict=draftDl31SeriesRegister(scope,details,sha('manifest'),true);
  assert.throws(()=>run({draftSha256:sha(JSON.stringify(conflict,null,2)+'\n')},conflict),/unresolved_slot/);
});

test('register CLI replays pinned tournament sources, reports a clock difference and names missing receipts',async t=>{
  const {report,scope,details}=await registerSources();
  const root=resolve(import.meta.dirname,'../..');
  const dir=await mkdtemp(join(root,'.tools','dl31-register-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const rawDetails=[...details].map(([matchId,m],index)=>({matchId,rawBody:JSON.stringify({match_id:matchId,leagueid:900,
    series_id:800,start_time:Date.parse(m.startedAt)/1000,duration:1800+index*30,radiant_win:true})}));
  const file=join(dir,'report.json'),detailDir=join(dir,'details');
  await writeFile(file,JSON.stringify(report));
  const archive=await captureSyntheticDetails(scope,detailDir,report,rawDetails,observedAt);
  const make=(pin=archive.manifestSha256)=>spawnSync(process.execPath,['tools/research/prepare-dl31-series-register-draft.mjs',
    file,scope.reportSha256,detailDir,pin,'--synthetic'],{cwd:root,encoding:'utf8',timeout:30000});
  const result=make();
  assert.equal(result.status,0,result.stderr);
  const summary=JSON.parse(result.stdout),bytes=await readFile(summary.path);
  assert.equal(summary.sha256,sha(bytes));
  assert.equal(summary.slotsWithIssues,1);
  assert.equal(make().stdout,result.stdout);
  const draft=JSON.parse(bytes),[group,technical]=draft.slots;
  assert.equal(draft.status,'awaiting_owner_review');
  assert.equal(draft.syntheticOnly,true);
  assert.equal(draft.playedMapCount,2);
  assert.equal(group.excludedWholeSeries,true);
  assert.deepEqual(group.mapIds,['500','501']);
  assert.deepEqual(group.reasons,['PROVIDER_TIMES_DIFFER']);
  assert.equal(group.maps[1].completionDifferenceMs,30000);
  assert.equal(group.completedAt,'2027-01-20T10:30:30.000Z');
  assert.equal(group.nativeSeriesId,'800');
  assert(technical.technicalNoMaps);
  assert.deepEqual(technical.mapIds,[]);
  assert.equal(technical.nativeSeriesId,null);
  assert.equal(technical.completedAt,null);
  assert(!bytes.toString().includes('radiant_win'));
  assert.equal(JSON.parse(make(sha('wrong')).stderr).reason,'discovery_file_sha_mismatch');
  await unlink(join(detailDir,'map-501.json'));
  assert.deepEqual(JSON.parse(make().stderr).missingMapIds,['501']);
});

test('applies frozen and current exclusions in all namespaces and preserves the played-map denominator',async ()=>{
  const source = fixture();
  source.registration.inventory.mapIds.push('501');
  source.registration.inventory.pandaScoreMeetingIds.push('41');
  source.registration.evidence.exclusionUnionSha256 = sha(JSON.stringify(source.registration.inventory));
  source.shared.inventory.openDotaSeriesIds.push('800');
  source.native.exposure.inventorySha256 = sha(JSON.stringify(source.shared.inventory));
  source.native.series[0].reasons = ['OPENDOTA_SERIES_ALREADY_EXPOSED'];
  const result = await run(source);
  assert.equal(result.slots[0].status,'excluded_whole_series');
  assert.deepEqual(result.slots[0].excluded.registered.mapIds,['501']);
  assert.deepEqual(result.slots[0].excluded.registered.pandaScoreMeetingIds,['41']);
  assert.deepEqual(result.slots[0].excluded.shared.openDotaSeriesIds,['800']);
  assert.equal(result.playedMapCount,2);
});

test('reports absent and extra slots and refuses to certify coverage',async ()=>{
  const source = fixture();
  const [group] = source.bodies.get('701');
  source.bodies.set('701',[{...group,id:44}]);
  source.bodies.delete('702');
  const result = await run(source);
  assert.deepEqual(result.missingStages,['702']);
  assert.deepEqual(result.unregisteredPandaScoreMeetings,['44']);
  assert.deepEqual(result.unboundValveNodes,['555']);
  assert(result.slots.every(row=>row.reasons.includes('PANDASCORE_SLOT_MISSING')));
  assert.equal(result.playedMapCount,null);
});

test('flags divergent map order and missing native IDs',async ()=>{
  const source = fixture(), [group] = source.bodies.get('701');
  group.games[0].dota_match_id = 501;
  group.games[1].dota_match_id = 500;
  const swapped = await run(source);
  assert.deepEqual(swapped.slots[0].reasons,['VALVE_PANDASCORE_MAP_SEQUENCE_UNVERIFIED']);
  delete group.games[0].dota_match_id;
  const missing = await run(source);
  assert.deepEqual(missing.slots[0].reasons,['PANDASCORE_NATIVE_MAP_ID_UNVERIFIED']);
  source.shared.inventory.mapIds.push('500');
  source.native.exposure.inventorySha256 = sha(JSON.stringify(source.shared.inventory));
  delete group.games[1].dota_match_id;
  group.games[0].dota_match_id = 501;
  const partiallyObserved = await run(source);
  assert.deepEqual(partiallyObserved.slots[0].reasons,
    ['PANDASCORE_NATIVE_MAP_ID_UNVERIFIED','POSSIBLE_EXPOSURE_IN_UNBOUND_SERIES']);
});

test('rejects unmatched registration scope and tampered final bytes',async ()=>{
  const source = fixture(), archive = finalArchive(source);
  await assert.rejects(run(source,{...archive,read:()=>Buffer.from('[]')}),/swiss_final_body_changed/);
  source.registration.evidence.slots[0].matchId = '42';
  await assert.rejects(run(source),/dl31_registered_slot_mismatch/);
});
