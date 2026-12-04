import test from 'node:test';
import assert from 'node:assert/strict';
import {applyValveEvidence,selectValveEvidence} from '../../tools/research/dl30-valve-results.mjs';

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
