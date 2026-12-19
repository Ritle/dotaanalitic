import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {evidence,indexMaps,reviewPlayers,pastLineups,checkStage} from '../../tools/research/bo3-vps/account-evidence.mjs';
import {previousSlots,parseRegistry,formatReport,watchChanges} from '../../tools/research/bo3-vps/accounts.mjs';

const cutoff='2026-12-19T10:00:00Z',early='2026-12-01T10:00:00Z';
const member=accountId=>({accountId:String(accountId)});
const map={matchId:'101',isPro:true,startedAtUs:'1',completedAtUs:'2',fetchedAtUs:'3',labelVerifiedAtUs:'4',
  teamA:[1,2,3,4,5].map(member),teamB:[6,7,8,9,10].map(member)};
const entry=(accountId,nickname,aliases=[],identityStatus='verified')=>({accountId,
  observations:[{nickname,aliases,identityStatus,recordedAt:early}]});
function source(entries=[],extra={}) {
  return evidence({cutoff,frame:{history:[map],owners:new Map(['1','2','3','4','5'].map(a=>[a,a])),frozenAt:early},
    archive:[],catalogue:{publishedAt:early,data:{players:entries}},...extra});
}
const gap={missing:['15'],review:['1','2','3','4',null].map((anchor,i)=>({
  id:String(i+11),name:i===4?'Old Nick':null,anchor,blocked:false}))};

test('operator watch refreshes on a changed roster, retries failures and skips unchanged pages',async()=>{
  const first={...gap,stage:'1',team:'2',page:'7',cutoff:early,rosterSha:'abc'};
  const second={...first,page:'8',cutoff};
  let calls=0;
  const refresh=watchChanges(async rows=>{
    calls++;
    if(calls===2)throw Error('offline');
    return rows[0]?.page??'empty';
  });
  assert.equal(await refresh([first]),'7');
  assert.equal(await refresh([second]),undefined);
  const changed={...second,review:second.review.map(p=>({...p,blocked:!p.anchor}))};
  await assert.rejects(refresh([changed]),/offline/);
  assert.equal(await refresh([changed]),'8');
  assert.equal(await refresh([]),'empty');
  assert.equal(await refresh([]),undefined);
  assert.equal(await refresh([second]),'8');
  assert.equal(calls,5);
  assert.equal(await refresh([second],true),'8');
  assert.equal(calls,6);
});

test('maps require a pro flag, ten distinct accounts, completion and evidence strictly before the cutoff',()=>{
  const edge=String(BigInt(Date.parse(cutoff))*1000n);
  for(const column of ['startedAtUs','completedAtUs','fetchedAtUs','labelVerifiedAtUs'])
    assert.equal(indexMaps([{...map,[column]:edge}],cutoff).count,0);
  assert.equal(indexMaps([{...map,isPro:null},{...map,teamB:map.teamA},{...map,teamA:[member(1)]}],cutoff).count,0);
  assert.equal(indexMaps([map,{...map,teamA:map.teamB,teamB:map.teamA}],cutoff).count,1);
  assert.throws(()=>indexMaps([map,{...map,teamB:[6,7,8,9,11].map(member)}],cutoff),/conflicting/);
});
test('aliases survive a transfer and count one shared map, opponents never count',()=>{
  const [row]=reviewPlayers(gap,source([entry('5','New',['OLD NICK']),entry('9','Old Nick')]));
  assert.equal(row.status,'ambiguous');
  assert.deepEqual(row.candidates.map(c=>[c.account,c.together,c.r2]),[['5',1,true],['9',0,false]]);
  assert.ok(row.candidates[0].sources.includes('прежний ник'));
});
test('a different account of a confirmed teammate, a conflict or a blocked decision requires review',()=>{
  const a=source([entry('25','Old Nick')]);
  a.owners.set('25','1');
  assert.equal(reviewPlayers(gap,a)[0].status,'conflict');
  const b=source([entry('5','Old Nick'),entry('5','New',[],'conflict')]);
  assert.equal(reviewPlayers(gap,b)[0].status,'conflict');
  const copy=structuredClone(gap);
  copy.review[4].blocked=true;
  assert.equal(reviewPlayers(copy,source())[0].status,'conflict');
  copy.review[4].anchor='5';
  assert.throws(()=>reviewPlayers(copy,a));
});
test('missing names stay unresolved and one account for two slots conflicts',()=>{
  assert.equal(reviewPlayers(gap,source())[0].status,'unknown');
  const same={missing:gap.review.map(p=>p.id),review:gap.review.map(p=>({...p,anchor:null,name:'Old Nick'}))};
  const rows=reviewPlayers(same,source([entry('5','Old Nick')]));
  assert.ok(rows.every(r=>r.status==='conflict'&&r.candidates[0].together===null));
});
test('reuse across opponents conflicts on the same stage, a transfer between stages is allowed',()=>{
  const a=source([entry('5','Old Nick')]);
  const team={stage:'100',players:reviewPlayers(gap,a),anchors:[]};
  const second={stage:'200',players:[],anchors:['5']};
  checkStage([team,second],a.owners);
  assert.equal(team.players[0].status,'review');
  second.stage='100';
  checkStage([team,second],a.owners);
  assert.equal(team.players[0].status,'conflict');
});
test('PC2 numeric evidence follows a changed name only before cutoff and remains a suggestion',()=>{
  const publication={publishedAt:early,lineups:[{providerTeamId:'22',boundAt:early,
    players:gap.review.map((p,i)=>({providerPlayerId:p.id,accountId:String(i+1)}))}]};
  const [row]=reviewPlayers(gap,source([],{publication}));
  assert.equal(row.status,'review');
  assert.deepEqual(row.candidates[0].sources,['ПК2']);
  publication.publishedAt=cutoff;
  assert.equal(reviewPlayers(gap,source([],{publication}))[0].status,'unknown');
});
test('the OpenDota receipt needs a digest, valid Steam64 and an earlier timestamp',()=>{
  const body=JSON.stringify([{account_id:6,name:'Old Nick',steamid:'76561197960265733'}]);
  const receipt={body,sha256:createHash('sha256').update(body).digest('hex'),fetchedAt:early};
  const registry=parseRegistry(receipt,cutoff);
  assert.equal(reviewPlayers(gap,source([],{registry}))[0].status,'unknown');
  assert.throws(()=>parseRegistry({...receipt,fetchedAt:cutoff},cutoff));
  assert.throws(()=>parseRegistry({...receipt,body:'[]'},cutoff));
});
test('past match slots expose a stand-in separately, never assign the fifth by elimination',async()=>{
  const past=await previousSlots(cutoff);
  assert.equal(past.length,22);
  assert.deepEqual(await previousSlots(early),[]);
  assert.equal(past.some(s=>s.name==='Mikey'),false);
  const known=past.filter(s=>s.team==='Team Synapse'&&s.name!=='Danial').map(s=>s.account);
  const rows=reviewPlayers(gap,source([],{past}));
  assert.equal(rows[0].status,'unknown');
  assert.deepEqual(pastLineups(rows,known,past).map(r=>r.unassigned),['876690044','876690044']);
  const result=formatReport({teams:[{name:'T\u001b\n',anchors:known,players:rows,past:[]}]});
  assert.doesNotMatch(result,/\u001b|876690044/);
});
