import test from 'node:test';
import assert from 'node:assert/strict';
import {compareFirstMapLineups,frozenAccounts} from '../../tools/research/dl30-first-map-lineups.mjs';
import {sha} from '../../tools/research/research-inputs.mjs';

// Synthetic accounts. Team A is Dire; expected rows and actual slots arrive in reverse order.
const idsA=['1','2','3','4','5'],idsB=['6','7','8','9','10'];
const sides=[{providerTeamId:'1654',players:idsB.map(accountId=>({accountId}))},
  {providerTeamId:'1647',players:idsA.map(accountId=>({accountId}))}];
const body=JSON.stringify({meeting:{providerMatchId:'100'},sides});
const score={teamA:'1647',teamB:'1654',meetingId:'100',inputSha256:sha(body)};
const expected=frozenAccounts(score,body);
const link={valveState:'corroborated',firstMapId:'101',correct:false};
const lineup=(a,b)=>a.map((id,i)=>[128+i,id]).concat(b.map((id,i)=>[i,id])).reverse();
const detail={id:'101',teams:['2586976','2163'],lineup:lineup(idsA,idsB)};
const compare=(details,extra={})=>compareFirstMapLineups(score,expected,link,{node:{details},...extra});

test('binds expected accounts to the immutable score input and matches actual slots by organization',()=>{
  assert.deepEqual(expected,[idsA,idsB]);
  assert.throws(()=>frozenAccounts(score,body+' '));
  assert.throws(()=>frozenAccounts({...score,meetingId:'200'},body));
  assert.equal(compare([detail]).status,'matched');
  const other={...detail,teams:detail.teams.toReversed(),lineup:lineup(idsB.toReversed(),idsA.toReversed())};
  assert.equal(compare([detail,other]).status,'matched');
  const alternate={...detail,lineup:lineup(['123',...idsA.slice(1)],idsB)};
  const diff=compare([alternate]);
  assert.equal(diff.status,'account_difference');
  assert.deepEqual(diff.teams,[{teamId:'1647',expectedOnly:['1'],actualOnly:['123']},
    {teamId:'1654',expectedOnly:[],actualOnly:[]}]);
  assert.equal(compare([detail,alternate]).status,'conflicting_receipts');
  assert.equal(compare([detail],{comparisonFallback:alternate}).status,'conflicting_receipts');
  assert.equal(compareFirstMapLineups(score,expected,{...link,clockDetailSource:'opendota'},
    {node:{details:[]},fallback:alternate}).source,'opendota');
  assert.equal(link.correct,false);
});

test('missing, anonymized or duplicate accounts and unverified map binding cannot assert a replacement',()=>{
  for(const rows of [undefined,detail.lineup.slice(1),lineup(idsA,idsA),lineup(['4294967295',...idsA.slice(1)],idsB),
    detail.lineup.map(([,id])=>[0,id])])
    assert.equal(compare([{...detail,lineup:rows}]).status,'actual_unavailable');
  assert.equal(compare([{...detail,id:'102'}]).status,'actual_unavailable');
  assert.equal(compareFirstMapLineups(score,[idsA,[]],link,null).status,'expected_unavailable');
  assert.equal(compareFirstMapLineups(score,expected,{valveState:'native_clock_conflict'},null).status,'awaiting_first_map_evidence');
});
