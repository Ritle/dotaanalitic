import test from 'node:test';
import assert from 'node:assert/strict';
import {applyValveEvidence,selectValveEvidence} from '../../tools/research/dl30-valve-results.mjs';
import {resolveSeriesClocks} from '../../tools/research/dl30-feed-results.mjs';
import {readOpenDotaClock} from '../../tools/research/dl30-opendota-clock.mjs';
import {OpenDotaError} from '../../packages/ingestion/dist/opendota/client.js';

// Synthetic BO3. The provider positions and the native side order are deliberately different.
const score={meetingId:'1',teamA:'1647',teamB:'1654',status:'scored',researchTeamAWinProbability:.7};
const match={id:'1',serie_id:11243,tournament_id:22545,opponents:[{opponent:{id:1654}},{opponent:{id:1647}}],
  games:[{id:12,position:2,length:2500,winner:{id:1647}},{id:11,position:1,length:2400,winner:{id:1647}}]};
const provider={status:'verified_provider_result',firstMapAt:'2026-12-02T10:01:00Z',endedAt:'2026-12-02T12:00:00Z',
  providerGameIds:['11','12'],beforeFirstMap:true,beforeSchedule:true,correct:true};
const start='2026-12-02T10:00:00.000Z';
const node={seriesId:'9',complete:true,teams:['2586976','2163'],start,
  matches:[{id:'51',winner:'2163',duration:2400},{id:'52',winner:'2163',duration:2500}],
  details:[{id:'51',teams:['2163','2586976'],start,duration:2400,fetchedAt:'2026-12-02T11:00:00Z'}]};
const graph={fetchedAt:'2026-12-02T13:00:00Z'};
const proof=selectValveEvidence({graph,nodes:[node]},[match],score);

test('new revisions corroborate a duration discrepancy only with all clocks, cache partial receipts and replay offline',async()=>{
  const games=[{...match.games[0],length:4000,begin_at:'2026-12-02T11:01:00Z',end_at:'2026-12-02T11:59:00Z'},
    {...match.games[1],begin_at:provider.firstMapAt,end_at:'2026-12-02T10:52:00Z'}];
  const m={...match,games},target={score,witness:'2026-12-02T09:00:00Z'};
  const receipts=node.matches.map((map,i)=>({...map,teams:node.teams,provider:'opendota',league:'20635',
    sha256:'f'.repeat(64),start:i?'2026-12-02T11:00:00.000Z':start,fetchedAt:graph.fetchedAt}));
  const current=()=>({...proof,node:{...node,details:[]}});
  const partial=current();
  const pending=await resolveSeriesClocks(provider,target,m,partial,receipts[0],async()=>({error:'source_rate_limited'}),null);
  assert.equal(pending.mapOrderStatus,'protocol_missing');
  assert.equal(pending.correct,null);
  const completed=current(),requested=[];
  const result=await resolveSeriesClocks(provider,target,m,completed,null,async(n,map)=>{
    requested.push(map.id);return receipts[1];
  },partial.orderProof.receipts);
  assert.deepEqual(requested,['52']);
  assert.equal(result.correct,true);
  assert.equal(result.mapOrderStatus,'matched');
  assert.equal(result.orderEvidenceAt,new Date(graph.fetchedAt).toISOString());
  assert.deepEqual(applyValveEvidence(provider,target,m,JSON.parse(JSON.stringify(completed))),result);
  assert.equal(applyValveEvidence(provider,target,m,current()).valveState,'map_order_unconfirmed');
  assert.equal(applyValveEvidence(provider,{score,witness:start},m,completed).correct,null);
  completed.orderProof.receipts.reverse();
  assert.equal(applyValveEvidence(provider,target,m,completed).correct,null);
});

test('only missing native details request a backup and the recorded receipt replays offline',async()=>{
  const target={score,witness:'2026-12-02T09:00:00Z'};
  const missing=()=>({...proof,node:{...node,details:[]}});
  const sha256='d'.repeat(64), fetchedAt='2026-12-02T13:00:00.000Z';
  const data={match_id:'51',leagueid:'20635',radiant_team_id:'2163',dire_team_id:'2586976',
    radiant_win:true,start_time:Date.parse(start)/1000,duration:2400,
    players:[0,1,2,3,4,128,129,130,131,132].map(slot=>({player_slot:slot,account_id:slot+100}))};
  let calls=0;
  const client={getMatch:async id=>{
    calls++;assert.equal(id,'51');return {data,source:{payloadSha256:sha256,fetchedAt}};
  }};
  const fetchClock=n=>readOpenDotaClock(client,n);
  const check=(v,previous=null,t=target)=>resolveSeriesClocks(provider,t,match,v,previous,fetchClock);
  const evidence=missing();
  const link=await check(evidence);
  assert.equal(link.clockDetailSource,'opendota');
  assert.deepEqual(evidence.fallback.lineup,data.players.map(p=>[p.player_slot,String(p.account_id)]));
  assert.equal(link.correct,true);
  assert.deepEqual(applyValveEvidence(provider,target,match,evidence),link);
  assert.deepEqual(await check(missing(),evidence.fallback),link);
  assert.equal((await check(missing(),evidence.fallback,{score,witness:start})).correct,null);
  await check(proof);
  await check({state:'pair_ambiguous'});
  await check({...proof,node:{...node,details:[{...node.details[0],start:provider.firstMapAt}]}});
  assert.equal(calls,1);
  data.start_time+=1;
  const conflict=await check(missing());
  assert.equal(conflict.valveState,'fallback_detail_conflict');assert.equal(conflict.correct,null);
  data.radiant_win=false;
  assert.equal((await check(missing())).fallbackReason,'map_evidence_incomplete_or_conflicting');
  const limited=await resolveSeriesClocks(provider,target,match,missing(),null,n=>readOpenDotaClock({
    async getMatch(){throw new OpenDotaError('source_rate_limited');}
  },n));
  assert.equal(limited.fallbackReason,'source_rate_limited');assert.equal(limited.correct,null);
});

test('pre-start credit requires the witness to precede both clocks strictly',()=>{
  const check=(witness,p=provider,s=score)=>applyValveEvidence(p,{score:s,witness},match,proof);
  assert.equal(check('2026-12-02T09:59:59.999999Z').correct,true);
  assert.equal(check('2026-12-02T09:59:59.999999Z',{...provider,correct:false}).correct,false);
  const afterSchedule=check('2026-12-02T09:59:59.999999Z',{...provider,beforeSchedule:false});
  assert.equal(afterSchedule.reason,'NOT_BEFORE_SCHEDULE');
  assert.equal(afterSchedule.correct,null);
  for(const time of [start,'2026-12-02T10:00:30.000Z']){
    const r=check(time);
    assert.equal(r.reason,'NOT_BEFORE_FIRST_MAP');
    assert.equal(r.correct,null);
    assert.equal(r.beforeFirstMap,false);
    assert.equal(r.firstMapAt,start);
  }
  const earlier={...provider,firstMapAt:'2026-12-02T09:59:59.000123Z'};
  assert.equal(check('2026-12-02T09:59:59.000122Z',earlier).correct,true);
  assert.equal(check(earlier.firstMapAt,earlier).correct,null);
  assert.equal(check(null).reason,'WITNESS_MISSING');
  assert.equal(check('2026-12-02T09:00:00Z',provider,{...score,status:'skipped'}).correct,null);
});

test('ambiguous meetings, missing map receipts and conflicting evidence cannot award credit',()=>{
  const target={score,witness:'2026-12-02T09:00:00Z'};
  assert.equal(selectValveEvidence({graph,nodes:[node,node]},[match],score).state,'pair_ambiguous');
  assert.equal(selectValveEvidence({graph,nodes:[node]},[match,{...match,id:2}],score).state,'pair_ambiguous');
  for(const [change,state] of [[{details:[]},'first_map_detail_pending'],
    [{details:[{...node.details[0],start:provider.firstMapAt}]},'native_clock_conflict'],
    [{matches:node.matches.toReversed()},'map_order_unconfirmed'],
    [{matches:[node.matches[0],{...node.matches[1],winner:'2586976'}]},'map_results_conflict']]){
    const r=applyValveEvidence(provider,target,match,{...proof,node:{...node,...change}});
    assert.equal(r.valveState,state);assert.equal(r.correct,null);assert.equal(r.firstMapAt,null);
  }
  assert.equal(applyValveEvidence(provider,target,match,selectValveEvidence(null,[match],score)).correct,null);
  assert.equal(applyValveEvidence(provider,target,match,{...proof,graph:{fetchedAt:start}}).valveState,'graph_before_provider_completion');
});
