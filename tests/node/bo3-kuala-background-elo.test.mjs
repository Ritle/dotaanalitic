import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyMap,assignSeriesIdentity,mergeTrialOwnership} from '../../tools/research/prepare-kuala-background-elo-draft.mjs';
import {completeSeries} from '../../tools/research/series-five-history.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((player_slot,i)=>({player_slot,account_id:String(i+90)}));
const meta={match_id:'51',series_id:'41',leagueid:'31',series_type:1,start_time:100,duration:7,
  radiant_team_id:'21',dire_team_id:'22',tier:'premium',slots};
const open={...meta,radiant_win:true,lobby_type:1};
const stratz={id:51,seriesId:41,leagueId:31,startDateTime:100,durationSeconds:7,radiantTeamId:21,direTeamId:22,
  didRadiantWin:true,players:[...slots].reverse().map(x=>({playerSlot:x.player_slot,steamAccountId:Number(x.account_id),isRadiant:x.player_slot<128}))};
const times=['2026-12-09T23:28:57.091Z','2026-12-09T23:28:59.796Z'];

test('both providers must agree on native clock, opponents, slots and result', ()=>{
  const m=verifyMap(meta,open,stratz,times);
  assert.deepEqual(m.teamA,['90','91','92','93','94']);
  assert.deepEqual(m.teamB,['95','96','97','98','99']);
  assert.equal(m.start,'100000000');
  assert.equal(m.end,'107000000');
  assert.equal(m.radiantWon,true);
  assert.throws(()=>verifyMap(meta,open,{...stratz,didRadiantWin:false},times),/results disagree/);
  assert.throws(()=>verifyMap(meta,open,{...stratz,startDateTime:101},times),/map facts differ/);
  assert.throws(()=>verifyMap(meta,open,{...stratz,id:52},times),/map facts differ/);
});

test('rejects a public lobby, slot conflict or receipt before completion', ()=>{
  assert.throws(()=>verifyMap(meta,{...open,lobby_type:7},stratz,times),/unverified pro map/);
  const x=structuredClone(stratz);
  x.players[0].isRadiant=true;
  assert.throws(()=>verifyMap(meta,open,x,times),/side disagrees/);
  const bad=structuredClone(stratz);
  bad.players[0].steamAccountId=999;
  assert.throws(()=>verifyMap(meta,open,bad,times),/slots disagree/);
  assert.throws(()=>verifyMap(meta,open,stratz,[times[0],'1970-01-01T00:01:46.000Z']),/predates/);
});

test('two unverified Steam32 stay null and prevent completed series from becoming canonical', ()=>{
  const m=verifyMap(meta,open,stratz,times);
  const owners=new Map(slots.slice(0,8).map((s,i)=>[s.account_id,String(i+1)]));
  const result=assignSeriesIdentity([m],owners);
  assert.equal(result.canonicalComplete,false);
  assert.deepEqual(result.unknownAccounts,['98','99']);
  assert.deepEqual(result.maps[0].teamB.slice(-2).map(p=>p.playerId),[null,null]);
});

test('identity collisions block strict use even if every account has an assigned ID', ()=>{
  const m=verifyMap(meta,open,stratz,times);
  const owners=new Map(slots.map((s,i)=>[s.account_id,String(i+1)]));
  assert.equal(assignSeriesIdentity([m],owners).canonicalComplete,true);
  owners.set('99','1');
  const r=assignSeriesIdentity([m],owners);
  assert.equal(r.canonicalComplete,false);
  assert.deepEqual(r.duplicateCanonicalMapIds,['51']);
});

test('terminal verification rejects an extra map after clinch', ()=>{
  const m=verifyMap(meta,open,stratz,times);
  const maps=[m,{...m,id:'52',start:'110000000',end:'117000000'},{...m,id:'53',start:'120000000',end:'127000000'}];
  const native={id:'41',league:'31',teams:['21','22'],start:100,maps:maps.map(x=>x.id)};
  assert.equal(completeSeries(native,3,maps),null);
  const legal=[maps[0],{...maps[1],radiantWon:false},maps[2]];
  assert(completeSeries(native,3,legal));
});

const trialScope=['90','102644565','140613225'];
const trialBase=new Map([['90','1']]);
const trial={
  format:'bo3-kuala-isolated-identity-trial-v1',database:'pc2_kuala_elo_identity_trial_20261210',
  sourceDatabase:'dota_analytics_current',workingDatabaseWrites:0,sourceScopeUnchanged:true,eplScopeUnchanged:true,
  targetOutcomesRead:false,activationAllowed:false,
  inputs:{identities:'95fa0dec203d8b3219ce89cb54e4ee88b8f3eb4d3dbd1768d0d44ca1fa413f2c',
    priorDraft:'73a7aa5e06916f594df2efab44b8f335d11b8358869e146e0d5dd1acf60a337b'},
  approvedAccounts:trialScope.slice(1),
  applied:[{account:'102644565',alias:'iceice',idempotent:true,playerId:'2'},
    {account:'140613225',alias:'Cty',idempotent:true,playerId:'3'}],
  rows:trialScope.map((account,i)=>({account,playerId:String(i+1),status:'verified',observationIds:['proof:'+String(i+1)]}))
};

test('replays only the two confirmed accounts without changing the prior identity map', ()=>{
  const merged=mergeTrialOwnership(trialBase,trial,trialScope);
  assert.deepEqual([...merged],[['90','1'],['102644565','2'],['140613225','3']]);
  assert.deepEqual([...trialBase],[['90','1']]);
});

test('rejects a working-database receipt or a different original identity inventory', ()=>{
  assert.throws(()=>mergeTrialOwnership(trialBase,{...trial,database:'dota_analytics_current'},trialScope),/isolated/);
  assert.throws(()=>mergeTrialOwnership(trialBase,{...trial,inputs:{...trial.inputs,identities:'bad'}},trialScope),/different original/);
});

test('rejects changes to unrelated owners and new canonical collisions', ()=>{
  const changed=structuredClone(trial);
  changed.rows[0].playerId='88';
  assert.throws(()=>mergeTrialOwnership(trialBase,changed,trialScope),/unrelated identity/);
  const collided=structuredClone(trial);
  collided.rows[2].playerId='2';
  collided.applied[1].playerId='2';
  assert.throws(()=>mergeTrialOwnership(trialBase,collided,trialScope),/duplicate canonical/);
});
