import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {findLeague, projectGraph, projectMap, summarizeTiming} from '../../tools/research/bo3-live-timing-core.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const at = time => `2026-12-02T${time}:00.000Z`;
const plan = {edition:'DreamLeague Season 30', excludedLeagueIds:['20359'], expectedBo3:72,
  windowStart:at('00:00'),windowEnd:'2026-12-08T00:00:00.000Z'};
const catalogue = infos => findLeague({infos},plan);
const match = (id,winner) => ({id,winner,duration:600});
const graph = (nodeId,teams,matches,fetchedAt) => ({kind:'graph',slot:1,fetchedAt,
  value:[{nodeId,teams,matches,terminal:true}]});
const map = (id,teams,startedAt,fetchedAt) => ({kind:'map',fetchedAt,value:{matchId:id,startedAt,
  radiantTeamId:teams[1],direTeamId:teams[0],projectionSha256:id}});
const earlier = graph('1',['10','20'],[match('101','10'),match('102','10')],at('00:35'));
const later = graph('2',['10','30'],[match('103','10'),match('104','10')],at('01:35'));
const details = [
  map('101',earlier.value[0].teams,at('00:00'),at('00:38')),
  map('102',earlier.value[0].teams,at('00:20'),at('00:38')),
  map('103',later.value[0].teams,at('01:00'),at('01:38')),
  map('104',later.value[0].teams,at('01:20'),at('01:38'))
];
const report = receipts => summarizeTiming(plan,receipts,432);
const graphUrl = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=21300&delay_seconds=0';
const playedGraph = () => ({info:{league_id:21300},
  series_infos:[{series_id:31,series_type:1,team_id_1:10,team_id_2:20,match_ids:[101,102]}],
  node_groups:[{node_groups:[],nodes:[{node_id:1,node_type:2,series_id:31,team_id_1:10,team_id_2:20,
    team_1_wins:2,team_2_wins:0,has_started:true,is_completed:true,
    matches:[101,102].map(match_id => ({match_id,winning_team_id:10,duration:600}))}]}]});

test('catalogue requires the exact main edition and rejects duplicate or qualifying IDs', () => {
  const main = {name:plan.edition,league_id:21300};
  assert.equal(catalogue([main]),'21300');
  assert.equal(catalogue([{...main,name:plan.edition+' Qualifiers'}]),null);
  assert.equal(catalogue([{...main,league_id:20359}]),null);
  assert.equal(catalogue([main,{...main,name:'other'}]),null);
});

test('archived Valve graph and map use the roster validators and a terminal BO3', () => {
  const body = Buffer.from(JSON.stringify(playedGraph()));
  const result = projectGraph(body,{url:graphUrl,file:'graph',sha256:sha(body),fetchedAt:at('00:35')});
  assert.equal(result[0].terminal,true);
  assert.equal(result[0].markedIncomplete,false);
  const graphWithoutCompletion = JSON.parse(body);
  const node = graphWithoutCompletion.node_groups[0].nodes[0];
  for (const completion of [undefined,false]) {
    node.is_completed = completion;
    const bytes = Buffer.from(JSON.stringify(graphWithoutCompletion));
    const [row] = projectGraph(bytes,{url:graphUrl,file:'graph',sha256:sha(bytes),fetchedAt:at('00:35')});
    assert.equal(row.terminal,false);
    assert.equal(row.markedIncomplete,completion === false);
  }
  const mapUrl = 'https://www.dota2.com/webapi/IDOTA2DPC/GetLeagueMatchMinimal/v001?league_id=21300&match_id=101';
  const players = [0,1,2,3,4,128,129,130,131,132].map((player_slot,i) =>
    ({player_slot,account_id:100+i,team_number:Number(i>=5)}));
  const data = {match_id:101,start_time:Date.parse(at('00:00'))/1000,tourney:{league_id:21300,radiant_team_id:10,dire_team_id:20},players};
  const receipt = {url:mapUrl,fetchedAt:at('00:38')};
  assert.equal(projectMap(Buffer.from(JSON.stringify(data)),receipt,'21300','101').players.length,10);
  players[9].account_id = players[0].account_id;
  assert.throws(() => projectMap(Buffer.from(JSON.stringify(data)),receipt,'21300','101'));
});

test('last complete receipt sets availability and equality at start is too late', () => {
  const before = report([earlier,later,...details]);
  assert.equal(before.beforeStart,1);
  assert.equal(before.verifiedBo3,2);
  assert.equal(before.missingOrUnresolvedBo3,70);
  assert.equal(before.noVerifiedNextStart,1);
  const late = report([earlier,later,...details.slice(1),{...details[0],fetchedAt:at('01:00')}]);
  assert.equal(late.noCompleteReceiptBeforeStart,1);
  assert.equal(late.rows[0].preStartEvidence,'terminal_graph_map_details_pending');
  assert.equal(late.lateEvidence.terminalGraphMapDetailsPending,1);
});

test('distinguishes a verified unfinished node from a missing pre-start receipt', () => {
  const lateGraph = {...earlier,slot:4,fetchedAt:at('01:05')};
  const unfinished = {...earlier,slot:2,fetchedAt:at('00:50'),
    value:[{...earlier.value[0],terminal:false,markedIncomplete:true,reasons:['SOURCE_NODE_NOT_COMPLETED']}]};
  const reportWithEvidence = report([unfinished,lateGraph,later,...details]);
  assert.equal(reportWithEvidence.rows[0].preStartEvidence,'unfinished_graph_observed');
  assert.equal(reportWithEvidence.rows[0].lastUnfinishedGraphObservedAt,at('00:50'));
  assert.equal(reportWithEvidence.lateEvidence.unfinishedGraphObserved,1);

  for (const receipts of [
    [{...unfinished,fetchedAt:at('00:25')}],
    [{...unfinished,fetchedAt:at('01:00')}],
    [{...unfinished,value:[]}],
    [{...unfinished,value:[{...unfinished.value[0],markedIncomplete:false}]}],
    [{...unfinished,value:[{...unfinished.value[0],teams:['10','99']}]}],
    []
  ]) {
    const missing = report([...receipts,lateGraph,later,...details]);
    assert.equal(missing.rows[0].preStartEvidence,'no_conclusive_graph_receipt');
    assert.equal(missing.rows[0].lastUnfinishedGraphObservedAt,null);
    assert.equal(missing.lateEvidence.noConclusiveGraphReceipt,1);
  }
});

test('missing and conflicting receipts cannot establish complete history', () => {
  const partial = report([earlier,later,...details.slice(1)]);
  assert.equal(partial.verifiedBo3,1);
  assert.equal(partial.noCompleteReceiptBeforeStart,0);
  const conflict = {...details[0],fetchedAt:at('00:48'),value:{...details[0].value,projectionSha256:'changed'}};
  assert.equal(report([earlier,later,...details,conflict]).verifiedBo3,1);
  const possibleEarlier = {kind:'graph',slot:3,fetchedAt:at('00:45'),
    value:[{nodeId:'3',teams:['10','40'],terminal:false,reportedStartAt:at('00:44')}]};
  assert.equal(report([earlier,possibleEarlier,later,...details]).beforeStart,0);
});

test('poll reservations prevent duplicate requests and persist Retry-After across invocations', async () => {
  const journal = await mkdtemp(join(tmpdir(),'bo3-timing-test-'));
  const script = 'tools/research/bo3-live-timing.mjs';
  function run(atTime, action, ...args) {
    const fixture = `Date.now = () => Date.parse(${JSON.stringify(atTime)});
      globalThis.fetch = async () => new Response('slow down', {status:429, headers:{'Retry-After':'3600'}});`;
    const preload = 'data:text/javascript;base64,' + Buffer.from(fixture).toString('base64');
    return JSON.parse(execFileSync(process.execPath,['--import',preload,script,action,journal,...args],{encoding:'utf8'}));
  }
  try {
    assert.equal(run(at('00:00'),'poll').status,'provider_cooldown');
    assert.equal(run(at('00:01'),'poll').status,'slot_already_reserved');
    assert.equal(run(at('00:20'),'poll').status,'provider_cooldown');
    const output = join(journal,'report.json');
    run(at('00:41'),'report',output);
    const report = JSON.parse(await readFile(output,'utf8'));
    assert.equal(report.requestAttempts,1);
    assert.equal(report.rateLimits,1);
    assert.equal(report.reservedSlots,2);
    assert.equal(report.attemptsWithoutReceipt,0);
    assert.equal(report.documentedBeforeStartRate,null);
  } finally {
    await rm(journal,{recursive:true,force:true});
  }
});

test('report accepts a verified graph receipt saved by the earlier collector', async () => {
  const journal = await mkdtemp(join(tmpdir(),'bo3-timing-legacy-test-'));
  try {
    const payload = playedGraph();
    payload.node_groups[0].nodes[0].is_completed = false;
    const bytes = Buffer.from(JSON.stringify(payload));
    const bodySha256 = sha(bytes), fetchedAt = at('00:35');
    const projection = projectGraph(bytes,{url:graphUrl,file:'graph',fetchedAt,sha256:bodySha256});
    const receipt = {kind:'graph',slot:1,url:graphUrl,fetchedAt,bodySha256,httpStatus:200,
      value:projection.map(({markedIncomplete,...row}) => row)};
    const planBytes = await readFile('tools/research/bo3-live-timing-plan.json');
    await writeFile(join(journal,'slot-1.json'),JSON.stringify({slot:1,planSha256:sha(planBytes)}));
    await writeFile(join(journal,'attempt-1-0.json'),'{}');
    await writeFile(join(journal,bodySha256+'.body'),bytes);
    await writeFile(join(journal,'receipt-1-0.json'),JSON.stringify(receipt));
    const path = join(journal,'output.json');
    execFileSync(process.execPath,['tools/research/bo3-live-timing.mjs','report',journal,path]);
    const result = JSON.parse(await readFile(path,'utf8'));
    assert.equal(result.successfulGraphSlots,1);
    assert.equal(result.observedNodes,1);
  } finally {
    await rm(journal,{recursive:true,force:true});
  }
});

test('scheduled final report waits for close and is safe to rerun', async () => {
  const directory = await mkdtemp(join(tmpdir(),'bo3-timing-final-test-'));
  const output = join(directory,'final.json');
  function run(time, expectedError = false) {
    const fixture = "Date.now = () => Date.parse(" + JSON.stringify(time) + ")";
    const preload = 'data:text/javascript;base64,' + Buffer.from(fixture).toString('base64');
    const result = spawnSync(process.execPath,['--import',preload,'tools/research/bo3-live-timing.mjs',
      'report-final',join(directory,'journal'),output],{encoding:'utf8'});
    if (expectedError) {
      assert.equal(result.status,1);
      assert.match(result.stderr,/final report differs/);
      return;
    }
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  try {
    assert.equal(run('2026-12-07T23:59:59.999Z').status,'not_due');
    await assert.rejects(readFile(output),{code:'ENOENT'});
    assert.equal(run('2026-12-08T00:00:00.000Z').status,'saved');
    const bytes = await readFile(output);
    const report = JSON.parse(bytes);
    assert.equal(report.state,'window_closed');
    assert.equal(report.missedElapsedSlots,432);
    assert.equal(report.documentedBeforeStartRate,null);
    assert.equal(run('2026-12-10T00:00:00.000Z').status,'already_saved');
    assert.deepEqual(await readFile(output),bytes);
    const previousBytes = JSON.stringify({...report,missedElapsedSlots:431});
    await writeFile(output,previousBytes);
    run('2026-12-10T00:00:00.000Z',true);
    assert.equal(await readFile(output,'utf8'),previousBytes);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
