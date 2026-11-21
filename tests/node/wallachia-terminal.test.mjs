import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {seriesLabel,assess} from '../../tools/research/wallachia-bo3-assessment.mjs';
const policy=JSON.parse(await readFile(new URL('../../tools/research/series-validation-policy.json',import.meta.url)));
const accounts=Array.from({length:10},(_,i)=>String(i+1));
const slots=[0,1,2,3,4,128,129,130,131,132];
const row={edition:'9',seriesId:'1',teamAId:'20',teamBId:'30',mapIds:['101','100'],cutoffAt:new Date(500000).toISOString(),
  scenario:{targetMatchId:'100',teamA:accounts.slice(0,5).map(accountId=>({accountId})),teamB:accounts.slice(5).map(accountId=>({accountId}))}};
const node={reasons:[],leagueId:'9',providerSeriesId:'1',teams:['30','20'],bestOf:3,mapIds:['100','101'],score:[0,2],
  matches:row.mapIds.map(id=>({id,winner:'20',duration:50}))};
const makeMaps=()=>new Map(['100','101'].map((id,i)=>[id,{match_id:id,leagueid:'9',series_id:'1',series_type:1,duration:50,
  radiant_team_id:i?'30':'20',dire_team_id:i?'20':'30',tier:'premium',radiant_win:!i,start_time:500+i*500,slots,
  players:i?[...accounts.slice(5),...accounts.slice(0,5)]:accounts}]));
const observed=new Date(2000000).toISOString();
test('native teams and verified map wins survive side swaps and mid-series substitutions',()=>{
  const maps=makeMaps();
  assert.equal(seriesLabel(row,node,maps,observed).lineupStratum,'same_fives');
  maps.get('101').players[0]='999';
  const label=seriesLabel(row,node,maps,observed);
  assert.equal(label.teamAWon,true); assert.equal(label.lineupStratum,'changed');
  maps.get('101').players[0]=null;
  assert.equal(seriesLabel(row,node,maps,observed).lineupStratum,'unknown');
  maps.get('101').radiant_win=true;
  assert.equal(seriesLabel(row,node,maps,observed).status,'unavailable');
  maps.delete('101');
  assert.equal(seriesLabel(row,node,maps,observed).reason,'MISSING_MAP');
});
test('paired bootstrap uses one vote per series and keeps missing labels in coverage',()=>{
  const reg={denominator:4,window:{editionIds:['9']},assessment:{rules:policy.evaluation},rows:
    [1,2,3].map(i=>({...row,seriesId:String(i),included:true,eloDifference:0}))};
  const labels=reg.rows.map((r,i)=>({seriesId:r.seriesId,status:i===2?'unavailable':'verified',teamAWon:i===0,lineupStratum:'same_fives'}));
  const result=assess(reg,labels);
  assert.equal(result.coverage,0.5); assert.equal(result.model.n,2); assert.equal(result.model.brier,0.25);
  assert.equal(result.model.ece,0); assert.equal(result.model.accuracy,null);
  assert.deepEqual(result.upper95,{constantBrier:0,constantLogLoss:0,mapBrier:0,mapLogLoss:0,ece:0.5});
  assert.equal(result.passed,false);
  assert.throws(()=>assess(reg,[labels[0],labels[0],labels[2]]));
});
