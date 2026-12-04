import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizeBO3} from '../../tools/research/dl30-results-summary.mjs';

const candidate='example',spec='a'.repeat(64),at='2026-12-04T10:00:00Z';
const confirmed={candidateId:candidate,specSha256:spec,sourceFetchedAt:at,scoreStatus:'scored',status:'verified_provider_result',
  valveState:'corroborated',reason:'TIMELY_CROSSCHECKED_RESULT',beforeSchedule:true,beforeFirstMap:true,correct:true,
  teamA:'100',teamB:'200',winnerTeamId:'100',teamAProbability:0.75,lineups:{status:'matched'}};
const row=(meetingId,changes={})=>({...confirmed,meetingId,...changes});
const summarize=rows=>summarizeBO3(rows,candidate,spec);

test('accuracy counts one timely series verdict and retains all lineup groups in the denominator',()=>{
  const {total,byLineup,latestEvidenceAt,matches}=summarize([
    row('1'),row('2',{correct:false,winnerTeamId:'200',lineups:{status:'account_difference'}}),
    row('3',{lineups:undefined}),row('4',{status:'unresolved',meetingStatus:'running'}),
    row('5',{valveState:undefined,reason:'TIMELY_PROVIDER_RESULT'}),row('6',{scoreStatus:'skipped'}),
    row('7',{reason:'WITNESS_MISSING'}),row('8',{beforeSchedule:false}),row('9',{beforeFirstMap:false}),
    row('10',{correct:null}),row('11',{correct:false,specSha256:'b'.repeat(64)}),
    row('12',{candidateId:'another',sourceFetchedAt:'2026-12-05T00:00:00Z'})
  ]);
  assert.deepEqual(total,{series:10,correct:2,incorrect:1,pending:2,skipped:1,excluded:4,evaluated:3,accuracy:2/3,
    brierScore:(0.0625+0.5625+0.0625)/3,brierBaseline:0.25});
  assert.equal(byLineup.matched.brierScore,0.0625);
  assert.equal(byLineup.account_difference.brierScore,0.5625);
  assert.equal(byLineup.matched.evaluated,1);
  assert.equal(byLineup.account_difference.accuracy,0);
  assert.equal(byLineup.unconfirmed.accuracy,1);
  assert.equal(latestEvidenceAt,at);
  assert.deepEqual(matches.map(match=>match.favoriteProbability),[0.75,0.75,0.75,null,null,null,null,null,null,null]);
});

test('empty samples have no rate and changed opponents cannot count a meeting twice',()=>{
  assert.equal(summarize([]).total.accuracy,null);
  assert.equal(summarize([]).latestEvidenceAt,null);
  const {total,byLineup}=summarize([row('1',{teamB:'old'}),row('1',{teamB:'new'}),
    row('2',{status:'unresolved',reason:'SERIES_TECHNICAL_OR_ADVANTAGE'}),
    row('3',{status:'unresolved',meetingStatus:'canceled'}),row('4',{status:'awaiting_observation',lineups:undefined})]);
  assert.deepEqual(total,{series:4,correct:0,incorrect:0,pending:1,skipped:0,excluded:3,evaluated:0,accuracy:null,
    brierScore:null,brierBaseline:null});
  assert.equal(byLineup.unconfirmed.excluded,1);
  assert.equal(byLineup.unconfirmed.pending,1);
});

test('Brier preserves zero error and validates the frozen probability and winner of evaluated series',()=>{
  assert.equal(summarize([row('1',{winnerTeamId:'200',teamAProbability:0})]).total.brierScore,0);
  for(const teamAProbability of [null,NaN,-0.1,1.1])
    assert.throws(()=>summarize([row('1',{teamAProbability})]),/Invalid frozen BO3 probability/);
  assert.throws(()=>summarize([row('1',{winnerTeamId:'300'})]),/Invalid BO3 winner/);
});

test('meeting rows use frozen team identities and distinguish unconfirmed results, misses and skips',()=>{
  const teams={teamA:'1',teamB:'2',names:{'2':'Second','1':'First'},winnerTeamId:'1',teamAProbability:0.3,
    scoreA:2,scoreB:1,recordedAt:'2026-12-04T10:00:04Z'};
  const {matches}=summarize([
    row('1',{...teams,correct:false}),
    row('2',{...teams,valveState:'first_map_detail_pending'}),
    row('3',{...teams,scoreStatus:'skipped',scoreReasons:['INSUFFICIENT_PLAYER_HISTORY']}),
    row('4',{...teams,teamAProbability:0.5,correct:null}),
    row('5',{...teams,status:'unresolved',meetingStatus:'running'}),
    row('6',teams),row('6',{...teams,teamB:'3'})
  ]);
  assert.deepEqual(matches[0],{meetingId:'1',teams:'First — Second',status:'incorrect',lineup:'matched',
    favorite:'Second',favoriteProbability:0.7,winner:'First',score:{teamA:2,teamB:1},verifiedAt:teams.recordedAt,
    reasons:[],orderMethod:'map_durations',receiptProgress:null});
  assert.equal(matches[1].score,null);
  assert.equal(matches[1].verifiedAt,null);
  assert.deepEqual(matches[2].score,{teamA:2,teamB:1});
  assert(matches.slice(1).every(match=>match.favoriteProbability===null));
  assert.deepEqual(matches.slice(1).map(({status,favorite,winner,reasons})=>[status,favorite,winner,reasons]),[
    ['pending','Second',null,['first_map_detail_pending']],
    ['skipped',null,'First',['INSUFFICIENT_PLAYER_HISTORY']],
    ['excluded',null,'First',['NO_FAVORITE']],
    ['pending','Second',null,['running']],
    ['excluded',null,null,['MULTIPLE_PAIRINGS']]
  ]);
});

test('reserve progress counts played maps and distinguishes zero receipts from an unused policy',()=>{
  const reserve={mapOrderPolicy:'opendota-map-intervals-v1',providerGameIds:['10','11'],mapReceipts:2};
  const {matches}=summarize([row('1',reserve),row('2',{...reserve,valveState:'map_order_unconfirmed',mapReceipts:0}),
    row('3',{...reserve,providerGameIds:['1','2','3'],valveState:'map_order_unconfirmed',mapReceipts:2}),
    row('4',{valveState:'map_order_unconfirmed'})]);
  assert.deepEqual(matches.map(m=>[m.orderMethod,m.receiptProgress]),[
    ['opendota_intervals',{received:2,required:2}],['opendota_intervals',{received:0,required:2}],
    ['opendota_intervals',{received:2,required:3}],[null,null]]);
});

test('a running first-map conflict is visible until corroboration without changing the series verdict',()=>{
  const running={status:'unresolved',meetingStatus:'running',reason:'SERIES_NOT_FINISHED',lineups:undefined};
  const project=(state,changes={})=>summarize([row('1',{...running,runningFirstMap:{state},...changes})]);
  const conflict=project('first_map_binding_conflict');
  const resolved=project('corroborated',{lineups:{status:'matched'}});
  assert.deepEqual(conflict.total,resolved.total);
  assert.deepEqual(conflict.matches[0].reasons,['first_map_binding_conflict']);
  assert.deepEqual(resolved.matches[0].reasons,['running']);
  assert.equal(conflict.matches[0].lineup,'unconfirmed');
  assert.equal(resolved.matches[0].lineup,'matched');
  for(const {matches:[match]} of [conflict,resolved]){
    assert.equal(match.status,'pending');
    assert.equal(match.score,null);
    assert.equal(match.favoriteProbability,null);
  }
  assert.deepEqual(project('first_map_binding_conflict',{scoreStatus:'skipped'}).matches[0].reasons,['SCORE_SKIPPED']);
});
