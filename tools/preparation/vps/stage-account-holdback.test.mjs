import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {holdback,summarize} from './stage-account-holdback.mjs';
import {crosscheck,crosscheckSql} from './stage-account-crosscheck.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const now='2026-12-24T12:00:00.000Z';
function fixture(edit=()=>{}){
  const players=Array.from({length:5},(_,i)=>({providerPlayerId:String(800+i),accountId:String(2000+i),
    playerId:String(100+i),name:'Player '+i,identityStatus:'verified',proMaps:3}));
  const team={name:'Synthetic',providerTeamId:'51',players:players.map(({name,providerPlayerId})=>({name,providerPlayerId}))};
  const source={provider:'pandascore',adapterVersion:'test',endpoint:'/tournaments/22/rosters',
    fetchedAt:now,knownAt:null,payloadSha256:sha('roster'),attempts:1,rateLimitRemaining:null};
  const roster=JSON.stringify({data:[team],source});
  const maps=[1,2].map(n=>{
    const side={externalTeamId:'71',name:team.name,
      players:players.map(({accountId,name})=>({name,accountId,heroId:null,persona:null}))};
    edit(side.players);
    const other={externalTeamId:'73',name:'Opponent'};
    return {mapId:String(9000+n),status:'ready',startedAt:new Date(Date.parse(now)-86400000*n).toISOString(),
      source:{provider:'opendota',fetchedAt:now,payloadSha256:sha(String(n))},
      sides:[{side:'radiant',...(n===1?side:other)},{side:'dire',...(n===1?other:side)}]};
  });
  const body=JSON.stringify({leagueId:'5',leagueName:'test',checkedAt:now,maps});
  return {stage:'22',team:'51',receipt:'123',revision:2,players:players.reverse(),roster,roster_digest:sha(roster),
    fetched_at:now,checked_at:now,checked:now,body,digest:sha(body),league_id:'5'};
}

test('masks all 5 singles and 10 pairs, compares by provider ID, never emits player data',()=>{
  const result=holdback(fixture());
  assert.deepEqual(result.groups,[{known:4,exact:5,wrong:0,abstained:0},{known:3,exact:10,wrong:0,abstained:0}]);
  assert.equal(result.exactFiveDays,2);
  assert.deepEqual(result.nameCoverage,{stable:5,absent:0,partial:0,different:0});
  assert.doesNotMatch(JSON.stringify(result),/accountId|playerId|Player 0|providerPlayerId/);
});

test('missing name causes abstention only when that ID is hidden',()=>{
  const result=holdback(fixture(players=>{players[0].name=null;}));
  assert.deepEqual(result.nameCoverage,{stable:4,absent:1,partial:0,different:0});
  assert.deepEqual(result.groups,[{known:4,exact:4,wrong:0,abstained:1},{known:3,exact:6,wrong:0,abstained:4}]);
});

test('wrong replacement is counted separately even for a partly correct pair',()=>{
  const result=holdback(fixture(players=>{players[0].accountId='7000';}));
  assert.equal(result.exactFive,0);
  assert.equal(result.nameCoverage,null);
  assert.deepEqual(result.groups,[{known:4,exact:0,wrong:1,abstained:4},{known:3,exact:0,wrong:4,abstained:6}]);
});

test('separates changed nicknames from names missing on part of the evidence',()=>{
  let first=true;
  const result=holdback(fixture(players=>{
    players[0].name='Different';
    if(first)players[1].name=null;
    first=false;
  }));
  assert.deepEqual(result.nameCoverage,{stable:3,absent:0,partial:1,different:1});
  assert.deepEqual(result.groups.map(g=>g.exact),[3,3]);
});

test('rejects invalid receipts, late maps, expired roster and mismatched or unverified control labels',()=>{
  for(const change of [{stage:'23'},{roster_digest:sha('x')},{digest:sha('y')},{team:'99'},
    {checked_at:'2026-12-24T12:05:00.000Z'},{checked_at:'2026-12-24T11:59:59.999Z'}]){
    assert.throws(()=>holdback({...fixture(),...change}));
  }
  for(const change of [{accountId:'2000'},{playerId:'100'},{identityStatus:'unknown'},{providerPlayerId:'97'}]){
    const row=fixture();
    Object.assign(row.players[0],change);
    assert.throws(()=>holdback(row));
  }
  const row=fixture();
  assert.throws(()=>summarize({observedAt:now,controls:[row,row]}));
  assert.throws(()=>summarize({observedAt:'2026-12-23T12:00:00Z',controls:[row]}));
  assert.deepEqual(summarize({observedAt:now,controls:[]}).controls,[]);
});

function hints(){
  const receipt=fixture();
  const players=receipt.players.map(p=>({id:p.providerPlayerId,name:p.name,account:null,links:0,overlap:false}));
  const lookup=receipt.players.flatMap(p=>[false,true].map(history=>({q:p.name.toLowerCase(),history,
    cards:[{id:p.name==='Player 0'?'8888':p.accountId,name:p.name,aliases:[]}]})));
  const scope={capturedAt:now,rows:[{stage:'22',team:'51',teamName:'Synthetic',sha256:receipt.roster_digest,players}],reserved:[]};
  return {coverage:{scope,readOnly:true,ownerCount:1,catalogueOk:true,consistent:true,reviewed:1,lookup},receipts:[receipt]};
}

test('side membership counts Steam IDs independently of name, does not expose candidates',async()=>{
  const input=hints();
  const result=crosscheck(input);
  const [team]=result.teams;
  assert.equal(team.maps,2);
  assert.equal(team.namesSeen,5);
  assert.equal(team.singlesOnAll,4);
  assert.equal(team.singlesAbsent,1);
  assert.doesNotMatch(JSON.stringify(result),/accountId|Player 0|providerPlayerId/);
  assert.match(await crosscheckSql(),/^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;[\s\S]*ROLLBACK;\s*$/);
});

test('missing and stale lists are distinct from an absent team or nickname conflict',()=>{
  const input=hints();
  const state=()=>crosscheck(input).teams[0].status;
  const [receipt]=input.receipts;
  input.receipts=[];
  assert.equal(state(),'no_list');
  input.receipts=[receipt,receipt];
  assert.throws(state);
  input.receipts=[receipt];
  input.coverage.scope.rows[0].teamName='Synthetic.Other';
  assert.equal(state(),'no_side');
  input.coverage.scope.capturedAt='2026-12-24T18:00:00Z';
  assert.equal(state(),'stale');
  input.coverage.scope.capturedAt='2026-12-24T11:59:59Z';
  assert.throws(state);
});

test('changes and competing organizations never count as a stable side',()=>{
  const input=hints();
  const [receipt]=input.receipts;
  const body=JSON.parse(receipt.body);
  const side=body.maps[0].sides[0];
  const update=()=>{
    receipt.body=JSON.stringify(body);
    receipt.digest=sha(receipt.body);
    return crosscheck(input).teams[0];
  };
  side.players[1].accountId='7000';
  assert.equal(update().singlesOnSome,1);
  side.externalTeamId='72';
  assert.equal(update().status,'ambiguous_organization');
  side.externalTeamId='71';
  delete side.players;
  body.maps[0].sides[1].players=body.maps[1].sides[1].players;
  assert.equal(update().status,'incomplete');
});
