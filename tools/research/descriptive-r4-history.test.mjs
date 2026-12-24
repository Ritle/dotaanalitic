import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {screenGroups} from './descriptive-r4-history.mjs';

// Synthetic IDs for boundary cases.
const row={id:'10',league:'99',series:'5',series_type:1,radiant:'12',dire:'13'};
const members=[row,{...row,id:'11',radiant:'13',dire:'12'}];
const shared={sharedMapIds:[],sharedOpenDotaIds:[]};
const screen=(rows,unbound=[],leagues=[])=>screenGroups(rows.map(m=>m.id),rows,unbound,shared,{},leagues);

test('swapped sides stay together, edition alone is not a map or series hit',()=>{
  assert.equal(screen(members)[0].status,'candidate');
  assert.equal(screen(members,[],['99'])[0].status,'review_edition');
  assert.equal(screen(members,[{...row,league:'98',series:null}])[0].status,'candidate');
});
test('unknown series never merges by team names or adjacent IDs',()=>{
  const orphan={...row,series:null,id:'12'};
  const result=screen([...members,orphan],[orphan]);
  assert.deepEqual(result.map(g=>g.reasons),[['UNBOUND_R4_MEMBER_POSSIBLE'],['NO_SERIES']]);
  assert.equal(screen(members,[{...orphan,dire:null}])[0].status,'hold');
});
test('hold conflicting opponents, league, format and four maps reported as BO3',()=>{
  for (const change of [{dire:'19'},{league:'20'},{series_type:2},{radiant:null}])
    assert(screen([row,{...members[1],...change}])[0].reasons.includes('CONFLICT'));
  const four=[...members,{...row,id:'12'},{...row,id:'13'}];
  assert.deepEqual(screen(four)[0].reasons,['FORMAT_SIZE']);
  assert.equal(screen(four.map(m=>({...m,series_type:2})))[0].status,'candidate');
});
test('a protected sibling or series blocks the entire group, even without a direct hit',()=>{
  for (const change of [{sibling:['11']},{openDota:['5']},{direct:['10']}]) {
    const checks={draft:{direct:[],sibling:[],openDota:[],...change}};
    const [g]=screenGroups(['10'],members,[],shared,checks,[]);
    assert.deepEqual(g.siblings,['11']);
    assert.deepEqual(g.reasons,['FROZEN_OVERLAP']);
  }
  assert.equal(screenGroups(['10'],members,[],shared,{},[])[0].status,'hold');
  assert.deepEqual(screenGroups(['10'],members,[],{sharedMapIds:['11'],sharedOpenDotaIds:['5']},{},[])[0].reasons,
    ['SHARED_SERIES','SHARED_MEMBER']);
});
test('duplicate, missing and unrelated map metadata stop the comparison',()=>{
  assert.throws(()=>screen([...members,row]),/duplicate/);
  assert.throws(()=>screenGroups(['12'],members,[],shared,{},[]),/missing/);
  assert.throws(()=>screenGroups(['10'],[...members,{...row,id:'13',series:'6'}],[],shared,{},[]),/unrelated/);
});
test('stored review fully partitions the 49 original IDs and grants no import permission',async()=>{
  const read=async n=>JSON.parse(await readFile(new URL('../../docs/evidence/descriptive-r4-'+n+'-20261224.json',import.meta.url)));
  const {playerHistory}=await read('coverage'),report=await read('history');
  const ids=[...new Set(playerHistory.bySelectedPlayer.flatMap(p=>p.mapIds))].sort();
  assert.equal(ids.length,49);
  assert.deepEqual(report.byStatus,{
    candidate:{maps:27,priority:0,accountLinks:87},
    review_edition:{maps:10,priority:10,accountLinks:94},
    hold:{maps:12,priority:1,accountLinks:55}
  });
  assert.deepEqual(report.draftOriginalPartitions,[{
    matchId:'9072857576',seriesKey:'["opendota","1163385"]',partition:'development_test'
  }]);
  assert.deepEqual(report.liveAuditMapHits,['9073402068']);
  const status=series=>report.groups.find(g=>g.series===series).status;
  assert.equal(status('1089370'),'candidate');
  assert.equal(status('1166016'),'candidate');
  assert.equal(status('1163385'),'hold');
  assert.equal(status('1163460'),'hold');
  assert.equal(status('1164713'),'review_edition');
  assert.equal(report.leagueContext.reduce((n,g)=>n+g.maps,0),1375);
  assert.equal(report.leagueContext.find(g=>g.league==='19532').mapHits.bo3FreshAllowed,50);
  assert.deepEqual(report.checks.bo3FreshAllowed.direct,[]);
  assert.equal(report.leagueContext.find(g=>g.league==='19944').mapHits.draftR2,117);
  assert.deepEqual(report.checks.draftR2.sibling,['9072857576']);
  assert.deepEqual(report.groups.flatMap(g=>g.mapIds).sort(),ids);
  assert.deepEqual(report.groups.flatMap(g=>g.siblings).sort(),['9072857576','9073402068']);
  for (const [status,total] of Object.entries(report.byStatus)) {
    const maps=report.groups.filter(g=>g.status===status).flatMap(g=>g.mapIds);
    assert.equal(total.maps,maps.length);
    assert.equal(total.priority,playerHistory.atLeastNineSelectedAccounts.filter(p=>maps.includes(p.mapId)).length);
    assert.equal(total.accountLinks,playerHistory.bySelectedPlayer.flatMap(p=>p.mapIds).filter(m=>maps.includes(m)).length);
  }
  assert.deepEqual(report.groups.filter(g=>g.status==='candidate').flatMap(g=>g.reasons),[]);
  assert.equal(report.publicationAllowed,false);
  assert.equal(report.registrationAllowed,false);
  assert.equal(report.pandaScoreAliasesChecked,false);
});
