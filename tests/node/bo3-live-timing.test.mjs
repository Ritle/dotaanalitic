import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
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

test('catalogue requires the exact main edition and rejects duplicate or qualifying IDs', () => {
  const main = {name:plan.edition,league_id:21300};
  assert.equal(catalogue([main]),'21300');
  assert.equal(catalogue([{...main,name:plan.edition+' Qualifiers'}]),null);
  assert.equal(catalogue([{...main,league_id:20359}]),null);
  assert.equal(catalogue([main,{...main,name:'other'}]),null);
});

test('archived Valve graph and map use the roster validators and a terminal BO3', () => {
  const body = Buffer.from(JSON.stringify({info:{league_id:21300},
    series_infos:[{series_id:31,series_type:1,team_id_1:10,team_id_2:20,match_ids:[101,102]}],
    node_groups:[{node_groups:[],nodes:[{node_id:1,node_type:2,series_id:31,team_id_1:10,team_id_2:20,
      team_1_wins:2,team_2_wins:0,has_started:true,is_completed:true,
      matches:[101,102].map(match_id => ({match_id,winning_team_id:10,duration:600}))}]}]}));
  const graphUrl = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=21300&delay_seconds=0';
  const result = projectGraph(body,{url:graphUrl,file:'graph',sha256:sha(body),fetchedAt:at('00:35')});
  assert.equal(result[0].terminal,true);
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
