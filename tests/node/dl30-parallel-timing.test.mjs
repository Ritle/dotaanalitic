import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {discoverMaps,dueSources,projectDetail,summarize,timingState} from '../../tools/research/dl30-parallel-timing-core.mjs';

const plan={windowStart:'2026-12-03T10:30:00.000Z',windowEnd:'2026-12-04T03:00:00.000Z',minRetryMinutes:10,maxAttemptsPerSource:3};
const node={nodeId:'21',teams:['7','9'],reportedStartAt:'2026-12-03T11:00:00.000Z',
  reasons:['SOURCE_NODE_NOT_COMPLETED'],matches:[{id:'100',winner:'7',duration:1800}]};
const [target]=discoverMaps([node],plan);
const start=Date.parse(node.reportedStartAt)/1000;
const discoveryAt='2026-12-03T11:31:00.000Z';
const fetchedAt='2026-12-03T11:31:03.000Z';
const open={match_id:'100',leagueid:'20635',start_time:start,duration:1800,radiant_team_id:'7',dire_team_id:'9',radiant_win:true,
  players:[0,1,2,3,4,128,129,130,131,132].map((player_slot,i)=>({player_slot,account_id:String(i+50)}))};
const native={id:100,leagueId:20635,startDateTime:start,endDateTime:start+1800,durationSeconds:1800,radiantTeamId:7,direTeamId:9,
  didRadiantWin:true,players:open.players.map(p=>({playerSlot:p.player_slot,steamAccountId:Number(p.account_id),isRadiant:p.player_slot<128}))};

test('a scored map in a started BO3 is eligible before the series closes',()=>{
  assert.equal(target.mapId,'100');
  assert.deepEqual(discoverMaps([{...node,reportedStartAt:'2026-12-02T18:00:00.000Z'}],plan),[]);
  assert.deepEqual(discoverMaps([{...node,reasons:['SOURCE_WINNER_OUTSIDE_TEAMS']}],plan),[]);
  assert.deepEqual(discoverMaps([{...node,matches:[{...node.matches[0],winner:'8'}]}],plan),[]);
});
test('details require native membership, matching result and ten distinct slots/accounts',()=>{
  const a=projectDetail('openDota',open,target,'20635',fetchedAt);
  const b=projectDetail('stratz',native,target,'20635',fetchedAt);
  assert(a.complete&&b.complete);
  assert.equal(a.lineupSha256,b.lineupSha256);
  assert.deepEqual(a.lineup,open.players.map(({player_slot,account_id})=>[player_slot,account_id]));
  assert.deepEqual(b.lineup,a.lineup);
  assert(!projectDetail('openDota',{...open,match_id:'101'},target,'20635',fetchedAt).complete);
  assert(!projectDetail('openDota',{...open,radiant_win:false},target,'20635',fetchedAt).complete);
  assert(!projectDetail('stratz',{...native,endDateTime:start+1810},target,'20635',fetchedAt).complete);
  assert(!projectDetail('stratz',{...native,players:native.players.map(p=>({...p,steamAccountId:1}))},target,'20635',fetchedAt).complete);
  const incomplete=projectDetail('openDota',{...open,players:open.players.slice(1)},target,'20635',fetchedAt);
  assert.equal(incomplete.lineupSha256,null);
  assert.equal(incomplete.lineup,undefined);
});
test('an available provider stops independently and retries honor the later applicable wait',()=>{
  const graphs=[{fetchedAt:discoveryAt,maps:[target]}];
  const receipts=[{mapId:'100',source:'openDota',fetchedAt,detail:projectDetail('openDota',open,target,'20635',fetchedAt)},
    {mapId:'100',source:'stratz',fetchedAt,error:'rate_limited',retryAt:'2026-12-03T11:45:00.000Z'}];
  const [row]=timingState(graphs,receipts);
  assert.deepEqual(dueSources(row,plan,Date.parse('2026-12-03T11:44:00.000Z')),[]);
  assert.deepEqual(dueSources(row,plan,Date.parse('2026-12-03T11:45:00.000Z')),['stratz']);
  assert.deepEqual(dueSources({...row,attempts:[...receipts,receipts[1],receipts[1]]},plan,Date.parse('2026-12-03T12:00:00.000Z')),[]);
  const report=summarize([row]);
  assert.deepEqual(report.complete,{openDota:1,stratz:0});
  assert.equal(report.rows[0].first.openDota.afterDiscoveryMs,3000);
  assert.equal(report.rows[0].first.openDota.afterEndMs,63000);
});
test('conflicting graph updates withhold the prior detail from timing coverage',()=>{
  const a={fetchedAt:discoveryAt,maps:[target]},b={fetchedAt:'2026-12-03T11:45:00.000Z',maps:[{...target,winner:'9'}]};
  const attempts=[{mapId:'100',source:'openDota',fetchedAt,detail:projectDetail('openDota',open,target,'20635',fetchedAt)}];
  const [row]=timingState([b,a],attempts);
  assert.equal(row.discoveredAt,discoveryAt);
  assert.deepEqual(dueSources(row,plan,Date.parse(fetchedAt)),[]);
  assert.deepEqual(summarize([row]).complete,{openDota:0,stratz:0});
  assert.throws(()=>timingState([a],[{...attempts[0],fetchedAt:plan.windowStart}]),/Invalid detail receipt/);
});

test('paired timing requires matching compositions and evidence from the slower source',()=>{
  const graph={fetchedAt:discoveryAt,maps:[100,101,102,103,104].map(id=>({...target,mapId:String(id)}))};
  const last='2026-12-03T11:46:03.000Z';
  const a=projectDetail('openDota',open,target,'20635',fetchedAt);
  const b=projectDetail('stratz',native,target,'20635',fetchedAt);
  const receipt=(mapId,source,slot,at,detail)=>({mapId:String(mapId),source,slot,fetchedAt:at,detail});
  const attempts=[
    receipt(100,'openDota',12,fetchedAt,a),receipt(100,'stratz',12,'2026-12-03T11:31:04.000Z',b),
    receipt(101,'openDota',12,fetchedAt,a),receipt(101,'stratz',12,fetchedAt,{...b,complete:false,fullLineups:false}),
    receipt(101,'stratz',15,last,b),
    receipt(102,'openDota',12,fetchedAt,a),receipt(102,'stratz',15,last,b),
    {mapId:'102',source:'stratz',slot:12,fetchedAt,error:'rate_limited'},
    receipt(103,'openDota',12,fetchedAt,a),receipt(103,'stratz',12,fetchedAt,{...b,lineupSha256:'different'}),
    receipt(104,'openDota',12,fetchedAt,a),
  ];
  const report=summarize(timingState([graph],attempts));
  assert.deepEqual(report.comparison,{paired:4,agreeing:3,disagreeing:1,openDotaOnly:1,stratzOnly:0,
    noComplete:0,sameSlot:1,openDotaEarlier:1,stratzEarlier:0,uncertain:1,medianStratzMinusOpenDotaMs:450500});
  assert.equal(report.rows.find(r=>r.target.mapId==='102').timingComparison,'uncertain');
  assert.equal(report.rows.find(r=>r.target.mapId==='103').timingComparison,null);
});

test('final timing report waits for closure and preserves its first verified bytes',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'dl30-round2-final-'));
  const journal=join(directory,'journal'),output=join(directory,'final.json');
  const run=time=>{
    const clock='Date.now = () => Date.parse('+JSON.stringify(time)+')';
    const preload='data:text/javascript;base64,'+Buffer.from(clock).toString('base64');
    return JSON.parse(execFileSync(process.execPath,['--import',preload,'tools/research/dl30-parallel-timing.mjs',
      'report-final',journal,output],{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}));
  };
  try{
    assert.equal(run('2026-12-04T02:59:59.999Z').status,'not_due');
    await assert.rejects(readFile(output),{code:'ENOENT'});
    assert.equal(run('2026-12-04T03:00:00.000Z').status,'saved');
    const saved=await readFile(output,'utf8');
    const report=JSON.parse(saved);
    assert.equal(report.state,'window_closed');
    assert.equal(report.missedSlots,198);
    assert.equal(report.comparison.medianStratzMinusOpenDotaMs,null);
    assert.equal(run('2026-12-05T05:10:00.000Z').status,'already_saved');
    assert.equal(await readFile(output,'utf8'),saved);
    const different=JSON.stringify({...report,missedSlots:197});
    await writeFile(output,different);
    assert.throws(()=>run('2026-12-05T05:10:00.000Z'),/final report differs/);
    assert.equal(await readFile(output,'utf8'),different);
  }finally{
    await unlink(output).catch(error=>{if(error.code!=='ENOENT')throw error;});
    await rmdir(journal).catch(error=>{if(error.code!=='ENOENT')throw error;});
    await rmdir(directory);
  }
});
