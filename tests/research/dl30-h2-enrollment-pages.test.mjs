import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {buildFromPages} from '../../tools/research/build-dl30-h2-enrollment.mjs';
import {prepareFromRegistry} from '../../tools/research/prepare-dl30-h2-from-registry.mjs';
import {reviewDl30} from '../../tools/research/review-dl30-h2.mjs';
import {materializePage} from '../../tools/research/capture-dl30-h2-final-league-page.mjs';
import {compileDl31SourceRuntime} from '../../tools/research/build-dl31-source-archive.mjs';
import {buildSharedH2Membership,planSharedReservation} from '../../tools/research/dl30-h2-shared-membership.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {leagueRosterOriginal} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const fetchedAt='2026-12-14T01:00:00.000Z';
const inventory={mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
const json=x=>Buffer.from(JSON.stringify(x));
compileDl31SourceRuntime();
const {sourceFixture}=await import('../fixtures/conditional-source-binding.mjs');
function fixture() {
  const {archive}=sourceFixture();
  const start=Date.parse('2026-12-12T10:00:00Z')/1000;
  const targets=archive.targetMapIds.map(id=>archive.receipts.find(r=>r.matchId===id));
  const games=targets.map((r,i)=>{
    const body={...JSON.parse(r.rawBody),leagueid:'20635',start_time:start+i*4000};
    r.rawBody=JSON.stringify(body);
    r.bodySha256=r.originalPayloadSha256=sha(r.rawBody);
    return body;
  });
  archive.leagues.rawBody=JSON.stringify([{leagueid:20635,tier:'professional'},{leagueid:300,tier:'professional'}]);
  archive.leagues.bodySha256=sha(archive.leagues.rawBody);
  const at='2026-12-11T03:01:00.000Z',data=planSharedReservation(Date.parse(at),inventory,inventory,{});
  data.slots=data.slots.slice(0,1);
  const membership=buildSharedH2Membership({data,storedAt:at,sha256:sha(json(data))},[{slot:data.slots[0],h2Membership:{
    seriesId:'99',firstMapAt:new Date(start*1000).toISOString(),maps:targets.map(({matchId,receiptId})=>({matchId,receiptId}))}}],inventory);
  const matches=games.map(g=>({match_id:g.match_id,duration:g.duration,winning_team_id:100}));
  const teams={team_id_1:100,team_id_2:200};
  const info={...teams,series_id:712,series_type:1,start_time:start,match_ids:archive.targetMapIds};
  const node={...teams,series_id:712,node_id:42,node_type:2,has_started:true,is_completed:true,
    team_1_wins:2,team_2_wins:0,matches};
  const raw={info:{league_id:20635},series_infos:[info],node_groups:[{nodes:[node],node_groups:[]}]};
  const graph={kind:'graph',httpStatus:200,url:leagueRosterOriginal('20635'),fetchedAt,bodySha256:sha(json(raw))};
  const rawBody=JSON.stringify(games.map(g=>({match_id:g.match_id,start_time:g.start_time})));
  const page={status:'captured',endpoint:'/leagues/20635/matches',sequence:0,fetchedAt,rawBody,payloadSha256:sha(rawBody)};
  return {membership,archive,graph,raw,page};
}
const run=(f,exposure=inventory)=>buildFromPages(f.membership,f.archive,f.graph,json(f.raw),f.page,exposure);

test('combined preparation stops before the window and propagates missing maps and quota delays',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-13T23:59:59.999Z')});
  const digest='a'.repeat(64);
  const args=['membership',digest,'archive',digest,'graph',digest,'inventory',digest,'output'];
  assert.deepEqual(await prepareFromRegistry(args),{status:'window_open',availableAt:'2026-12-14T00:00:00.000Z'});
  for (const result of [{status:'awaiting_verified_maps'},{status:'page_incomplete',missingMapIds:['202']},
    {status:'page_unavailable',httpStatus:429,retryAfterMs:60000}]) {
    assert.deepEqual(await prepareFromRegistry([...args,'--retry-incomplete'],async captureArgs=>{
      assert.deepEqual(captureArgs,['membership',digest,'--retry-incomplete']);
      return result;
    }),result);
  }
});

test('one-command review never reads the files or services before the collection window closes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-13T23:59:59.999Z')});
  const digest='a'.repeat(64);
  const args=['missing',digest,'missing',digest,fetchedAt,'missing',digest,'missing',digest,'missing'];
  const unexpected=()=>assert.fail('service contacted before the window closed');
  assert.deepEqual(await reviewDl30(args,{exportArchive:unexpected,capturePage:unexpected}),
    {status:'window_open',availableAt:'2026-12-14T00:00:00.000Z'});
});

test('one-command review reports seven slots, replays identical bytes and preserves prior evidence',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
  const dir=await mkdtemp(join(root,'.tools','dl30-h2-review-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const f=fixture();
  f.membership.reservationSha256='bfb0d70269f2e63f23b7bad3db775502ef49cff718bafbb4bb5802ea58c766cc';
  const slots=['1847942','1847943','1847944','1847945','1847946','1847947','1847962'];
  f.membership.rows[0].slot=slots[0];
  f.membership.rows.push(...slots.slice(1).map(slot=>({slot,status:'awaiting_verified_maps'})));
  const write=async(name,value)=>{
    const path=join(dir,name),bytes=json(value);
    await writeFile(path,bytes);
    return [path,sha(bytes)];
  };
  const membership=await write('membership.json',f.membership),graph=await write('graph.json',f.graph);
  const exposure=await write('inventory.json',inventory),history=await write('history.json',{});
  await write(f.graph.bodySha256+'.body',f.raw);
  const args=[...membership,...history,fetchedAt,...graph,...exposure,dir];
  const pending=await write('pending-membership.json',{...f.membership,series:0,mapIds:[],
    rows:slots.map(slot=>({slot,status:'awaiting_verified_maps'}))});
  const unexpected=()=>assert.fail('service contacted without verified maps');
  assert.deepEqual(await reviewDl30([...pending,...args.slice(2)],{exportArchive:unexpected,capturePage:unexpected}),
    {status:'awaiting_verified_maps',pendingSlots:slots});
  const wait={status:'page_incomplete',missingMapIds:[f.archive.targetMapIds[0]]};
  assert.deepEqual(await reviewDl30(args,{capturePage:async()=>wait,
    exportArchive:()=>assert.fail('archive queried before page was ready')}),wait);
  const deps={
    capturePage:async input=>{
      assert.deepEqual(input,membership);
      return materializePage({page:f.page,status:'page_ready',replayed:true},dir);
    },
    exportArchive:async input=>{
      assert.deepEqual(input,[...membership,...history,fetchedAt,join(dir,'archive.json')]);
      const [output,sha256]=await write('archive.json',f.archive);
      return {output,sha256};
    }
  };
  const saved=await reviewDl30(args,deps);
  const bytes=await readFile(saved.output),report=JSON.parse(bytes);
  assert.equal(saved.sha256,sha(bytes));
  assert.equal(saved.status,'enrollment_incomplete');
  assert.deepEqual(saved.pendingSlots,slots.slice(1));
  assert.deepEqual(report.slots.map(row=>row.slot),slots);
  assert.deepEqual(report.slots[0].maps.map(row=>row.matchId),f.archive.targetMapIds);
  assert(report.slots[0].maps.every(row=>!row.eligible));
  assert.deepEqual(report.slots[1],{slot:slots[1],membershipStatus:'awaiting_verified_maps',
    seriesId:null,seriesReasons:[],maps:[]});
  assert(report.reasons.includes('EVENT_REGISTER_NOT_CLOSED'));
  assert.equal(report.verifiedProDenominator,2);
  assert.equal(report.syntheticOnly,true);
  assert.equal(report.scoringAllowed,false);
  assert.deepEqual(await reviewDl30(args,deps),saved);
  await writeFile(join(dir,'review.json'),'different bytes');
  await assert.rejects(reviewDl30(args,deps),/swiss_final_archive_conflict/);
  assert.equal(await readFile(saved.output,'utf8'),'different bytes');
});

test('preserves pending slots, detects disagreement and rechecks exposure',async()=>{
  const f=fixture();
  const pending=structuredClone(f);
  pending.membership.rows.push({slot:'1847936',status:'awaiting_verified_maps'});
  const review=await run(pending);
  assert.equal(review.denominatorComplete,false);
  assert.deepEqual(review.pendingSlots,['1847936']);
  assert(review.reasons.includes('EVENT_REGISTER_NOT_CLOSED'));
  f.raw.node_groups[0].nodes[0].matches[1].duration++;
  f.graph.bodySha256=sha(json(f.raw));
  await assert.rejects(run(f),/archive_valve_map_mismatch/);
  const missing=fixture();
  missing.page.rawBody=JSON.stringify(JSON.parse(missing.page.rawBody).slice(0,1));
  missing.page.payloadSha256=sha(missing.page.rawBody);
  await assert.rejects(run(missing),/unverified_map_or_teams/);
  const conflict=fixture();
  await assert.rejects(run(conflict,{...inventory,mapIds:[conflict.archive.targetMapIds[0]]}),/enrolled_series_exposure_changed/);
  const extra=fixture();
  const rows=JSON.parse(extra.page.rawBody);
  rows.push({...rows[0],match_id:'312',series_id:'343',leagueid:'20635'});
  extra.page.rawBody=JSON.stringify(rows);
  extra.page.payloadSha256=sha(extra.page.rawBody);
  const incomplete=await run(extra);
  assert.equal(incomplete.knownPossibleMaps,3);
  assert.equal(incomplete.denominatorComplete,false);
  assert(incomplete.reasons.includes('UNREGISTERED_OBSERVED_MAP'));
});

test('CLI replays pinned Valve and OpenDota pages into a usable enrollment file',async()=>{
  const dir=await mkdtemp(join(root,'.tools','dl30-h2-pages-'));
  try {
    const f=fixture(),args=[];
    for (const [name,value] of Object.entries({membership:f.membership,archive:f.archive,graph:f.graph,page:f.page,inventory})) {
      const path=join(dir,name+'.json'),bytes=json(value);
      await writeFile(path,bytes);
      args.push(path,sha(bytes));
    }
    const bodyPath=join(dir,f.graph.bodySha256+'.body');
    await writeFile(bodyPath,json(f.raw));
    const path=join(dir,'enrollment.json');
    const cli=()=>JSON.parse(execFileSync(process.execPath,['tools/research/build-dl30-h2-enrollment.mjs',...args,path],
      {cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}));
    const checked=cli();
    assert.deepEqual(cli(),checked);
    assert.equal(checked.denominatorComplete,true);
    assert.equal(checked.eligibleMaps,2);
    assert.deepEqual(checked.slots[0].maps,f.archive.targetMapIds.map(matchId=>({matchId,eligible:true,reasons:[]})));
    const bytes=await readFile(path);
    assert.equal(sha(bytes),checked.sha256);
    const input=JSON.parse(bytes);
    assert.deepEqual(input.preparedTargetIds,f.archive.targetMapIds);
    assert.deepEqual(JSON.parse(input.registers[0].rawBody).series[0],{nativeSeriesId:'99',state:'finished',
      mapIds:f.archive.targetMapIds,completedAt:'2026-12-12T12:06:40.000Z'});
    const saved=JSON.parse(execFileSync(process.execPath,['tools/research/conditional-enrollment-files.mjs','build',
      path,checked.sha256,args[2],args[3],join(dir,'review')],{cwd:root,encoding:'utf8'}));
    assert.equal(saved.eligibleMaps,2);
    assert.equal(saved.verifiedProDenominator,2);
    assert.equal(saved.deployable,false);
    const combinedArgs=[...args.slice(0,6),...args.slice(8),join(dir,'combined.json')];
    const capture=async captureArgs=>{
      assert.deepEqual(captureArgs,args.slice(0,2));
      return materializePage({page:f.page,status:'page_ready',replayed:true},dir);
    };
    const combined=await prepareFromRegistry(combinedArgs,capture);
    assert.equal(combined.status,'enrollment_ready');
    assert.equal(combined.enrollment.sha256,checked.sha256);
    assert.equal(combined.enrollment.sources.pageSha,combined.page.sha256);
    assert.deepEqual(await readFile(combined.enrollment.output),bytes);
    assert.deepEqual(await prepareFromRegistry(combinedArgs,capture),combined);
    const pendingMembership=structuredClone(f.membership);
    pendingMembership.rows.push({slot:'1847936',status:'awaiting_verified_maps'});
    const pendingBytes=json(pendingMembership),pendingPath=join(dir,'pending.json');
    await writeFile(pendingPath,pendingBytes);
    const partial=await prepareFromRegistry([pendingPath,sha(pendingBytes),...combinedArgs.slice(2,-1),join(dir,'partial.json')],
      async()=>combined.page);
    assert.equal(partial.status,'enrollment_incomplete');
    assert.deepEqual(partial.enrollment.pendingSlots,['1847936']);
    await assert.rejects(prepareFromRegistry(combinedArgs,async()=>({...combined.page,sha256:'0'.repeat(64)})),
      /discovery_file_sha_mismatch/);
    assert.deepEqual(await readFile(combined.enrollment.output),bytes);
    await writeFile(bodyPath,'{}');
    assert.throws(cli,error=>error.stderr.includes('discovery_file_sha_mismatch'));
    assert.deepEqual(await readFile(path),bytes);
  } finally {await rm(dir,{recursive:true,force:true});}
});
