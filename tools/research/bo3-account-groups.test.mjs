import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreBo3WithConfirmedAccounts as score} from './score-bo3-account-group-candidate.mjs';

const link = {primaryAccount:'101', additionalAccount:'111', primaryId:'1', additionalId:'11',
  confirmedAt:'1970-01-01T00:00:00.001Z'};
const side = n => Array.from({length:5},(_,i)=>({accountId:String(n+i+100),playerId:String(n+i)}));
const target = {mapIds:[],seriesKey:'future',cutoffAtUs:'2000',teamA:side(1),teamB:side(6)};
const alt = {accountId:'111',playerId:'11'};
const other = {...target, teamA:[alt,...target.teamA.slice(1)]};
const history = Array.from({length:6},(_,i)=>({matchId:String(i+1),seriesKey:'p'+i,startedAtUs:String(i*10),
  completedAtUs:String(i*10+8),isPro:true,teamAWon:i%3===0,teamA:(i%2===0?target:other).teamA,teamB:target.teamB}));

test('one chronological rating for either account, with the selected Steam32 preserved',()=>{
  assert.equal(score(history,target).candidate,null);
  const first=score(history,target,[link]), second=score(history,other,[link]);
  const a=first.teamA.find(p=>p.playerId==='1'), b=second.teamA.find(p=>p.playerId==='1');
  assert.equal(a.completedMaps,6);
  assert.deepEqual(b,{...a,accountId:'111'});
  assert.equal(a.accountId,'101');
  assert.equal(typeof first.candidate,'number');
  assert.equal(first.candidate,second.candidate);
  assert.equal(history[1].teamA[0].playerId,'11');
});
test('rejects duplicate maps, conflicting slots, overlapping games and late links',()=>{
  assert.throws(()=>score([...history,history[0]],target,[link]));
  const duplicate={...target,teamB:[alt,...target.teamB.slice(1)]};
  assert.throws(()=>score(history,duplicate,[link]),/same player in two slots/);
  assert.throws(()=>score([{...history[0],teamB:duplicate.teamB}],target,[link]),/same player in two slots/);
  assert.throws(()=>score([history[0],{...history[1],startedAtUs:'7'}],target,[link]),/overlapping/);
  assert.throws(()=>score(history,{...target,cutoffAtUs:'1000'},[link]),/after forecast cutoff/);
});

test('requires a listed Steam32 for either member of a group in the selected lineup',()=>{
  for (const [row, playerId] of [[target,link.primaryId],[other,link.additionalId]]) {
    const changed = {...row,teamA:[{accountId:'199',playerId},...row.teamA.slice(1)]};
    assert.throws(()=>score(history,changed,[link]),/unconfirmed Steam32 for grouped player/);
  }
});

test('requires a listed Steam32 for either member of a group on historical maps',()=>{
  for (const [index, playerId] of [[0,link.primaryId],[1,link.additionalId]]) {
    const changed = history.map((map,i)=>i===index
      ? {...map,teamA:[{accountId:'199',playerId},...map.teamA.slice(1)]}:map);
    assert.throws(()=>score(changed,target,[link]),/unconfirmed Steam32 for grouped player/);
  }
});

test('a third account needs its own link, while an unrelated player is left alone',()=>{
  const third = {accountId:'199',playerId:'19'};
  const thirdTarget = {...target,teamA:[third,...target.teamA.slice(1)]};
  const thirdHistory = history.map((map,i)=>i===1?{...map,teamA:thirdTarget.teamA}:map);
  const thirdLink = {...link,additionalId:third.playerId,additionalAccount:third.accountId};
  const absent = score(thirdHistory,thirdTarget,[link]);
  assert.equal(absent.candidate,null);
  assert.equal(absent.teamA.find(p=>p.playerId===third.playerId).completedMaps,1);
  const confirmed = score(thirdHistory,thirdTarget,[link,thirdLink]);
  const merged = confirmed.teamA.find(p=>p.playerId===link.primaryId);
  assert.equal(merged.accountId,third.accountId);
  assert.equal(merged.completedMaps,6);
  assert.equal(confirmed.candidate,score(history,target,[link]).candidate);
});

test('a numeric player ID cannot bypass the list of confirmed Steam32s',()=>{
  const malformed = {...target,teamA:[{accountId:'199',playerId:1},...target.teamA.slice(1)]};
  assert.throws(()=>score(history,malformed,[link]),/unconfirmed Steam32 for grouped player/);
});
