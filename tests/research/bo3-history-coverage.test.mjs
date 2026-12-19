import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {classify,parseReceipt,queryFor,roster} from '../../tools/research/bo3-vps/history-coverage.mjs';
import {csv,review} from '../../tools/research/bo3-vps/history-review.mjs';

const cutoff='2026-01-02T00:00:00.000Z',start=Date.parse(cutoff)/1000-1000;
const page='1',base={page,cutoff,rosterSha:'a'.repeat(64),stage:'1',team:'2',name:'Synthetic'};
const positions=['1','2','3','4','5'].map(id=>({id,name:'p'+id,anchor:id==='1'?'101':null,blocked:false}));
const row={...base,review:positions};
const team={...base,anchors:['101'],players:positions.slice(1).map(p=>({...p,status:'review',candidates:[{account:'10'+p.id}]}))};
team.players[0].status='unknown';team.players[0].candidates=[];
const report={page,cutoff,teams:[team]};

test('separates saved, owner-selected and candidate IDs without guessing or writing back',()=>{
  const players=roster(report,[row],{'2':'102'});
  assert.deepEqual(players.map(p=>p.source),['bound','owner','candidate','candidate','candidate']);
  assert.equal(positions[1].anchor,null);
  assert.throws(()=>roster(report,[row],{}));
  assert.throws(()=>roster(report,[row],{'2':'101'}));
  assert.throws(()=>roster(report,[row],{'2':'0'}));
  assert.throws(()=>roster(report,[{...row,rosterSha:'other'}],{'2':'102'}));
  const blocked=structuredClone(row);blocked.review[1].blocked=true;
  assert.throws(()=>roster(report,[blocked],{'2':'102'}));
});

const map='9123456789100000001';
const game=[map,'7','Example Qualifier','professional',start,'42',128];
function receipt(games) {
  const body=JSON.stringify({err:null,rowCount:1,rows:[{account:'1',games}]});
  return {body,query:queryFor(['1'],cutoff),sha256:createHash('sha256').update(body).digest('hex'),fetchedAt:cutoff};
}
test('checks receipt integrity, exact accounts, explicit zero and numeric string IDs',()=>{
  assert.equal(parseReceipt(receipt([game]),['1'],cutoff)[0].map,map);
  assert.deepEqual(parseReceipt(receipt([]),['1'],cutoff),[]);
  assert.throws(()=>parseReceipt({...receipt([]),body:'{}'},['1'],cutoff));
  assert.throws(()=>parseReceipt(receipt([game]),['2'],cutoff));
  assert.throws(()=>parseReceipt(receipt([game,game]),['1'],cutoff));
  assert.throws(()=>queryFor(['1 OR 1=1'],cutoff));
});
test('strict completion cutoff, valid Dire slots and no result projection',()=>{
  const sql=queryFor(['1'],cutoff);
  assert(sql.includes('m.start_time+m.duration<'+Date.parse(cutoff)/1000));
  assert(!sql.slice(0,sql.indexOf('FROM player_matches')).includes('radiant_win'));
  for(const [field,value] of [[4,Date.parse(cutoff)/1000],[6,5],[6,133]]) {
    const bad=[...game];bad[field]=value;
    assert.throws(()=>parseReceipt(receipt([bad]),['1'],cutoff));
  }
});

const [a]=parseReceipt(receipt([game]),['1'],cutoff),b={...a,account:'2',slot:0};
const snapshot={local:new Map(),received:new Set()};
function local(players) {
  return {...snapshot,local:new Map([[map,{league:'7',start,pro:true,complete:true,players}]])};
}
test('one map across two accounts, correct reversed slot order, missing links stay local',()=>{
  const [m]=classify([a,b],local([[0,'2','2'],[128,'1',null]]),new Map([[b.account,[{match:map}]]]));
  assert.equal(m.action,'check_links');
  assert.deepEqual(m.players.map(p=>[p.sourceSlot,p.linked,p.archive]),[[true,false,false],[true,true,true]]);
  assert.equal(classify([a],local([[128,'2','1']]),new Map())[0].action,'check_links');
  assert.equal(classify([a],local([[128,'1','1']]),new Map())[0].action,'covered');
  assert.throws(()=>classify([a,{...b,slot:a.slot}],snapshot,new Map()));
  assert.throws(()=>classify([a,{...b,start:1}],snapshot,new Map()));
});
test('distinguishes receipt-only, archive-only and absent maps',()=>{
  assert.equal(classify([a],{...snapshot,received:new Set([map])},new Map())[0].action,'check_local');
  assert.equal(classify([a],snapshot,new Map([['1',[{match:map}]]]))[0].action,'check_archive');
  assert.equal(classify([a],snapshot,new Map())[0].action,'check_source');
});

const players=[{account:'1',source:'owner'},{account:'2',source:'candidate'}];
const makeReport=games=>({format:'bo3-account-coverage-v1',purpose:'review_only',players,games});
test('discovery counts unique maps and keeps streamer and excluded events out of ordinary groups',()=>{
  const games=classify([a,b,{...a,map:'2',name:'Streamers Battle'}, {...a,map:'3',tier:'excluded'}],snapshot,new Map());
  const {summary}=review(makeReport(games),2026);
  const {gaps,rows}=review(makeReport(games),2026);
  assert.equal(gaps.length,2);
  assert.equal(rows.length,4);
  assert.equal(gaps[1][1],map);
  assert.equal(gaps[1].length,gaps[0].length);
  assert.equal(summary.period.unique,3);
  assert.equal(summary.period.standardMissing,1);
  assert.equal(summary.period.separateMissing,1);
  assert.equal(summary.period.unclassifiedMissing,1);
  assert.equal(summary.shortlist.length,0);
});
test('holds the whole observed group when a source ID, reviewed account or exposure marker is missing',()=>{
  const games=classify([a,{...a,map:'2'}],snapshot,new Map()).map(m=>({...m,mapListed:true,seriesListed:true}));
  assert.equal(review(makeReport(games),2026).summary.shortlist.length,1);
  for(const change of [{mapListed:false},{seriesListed:false},{sharedPointer:true},{players:[b]}]) {
    const changed=[games[0],{...games[1],...change}];
    assert.equal(review(makeReport(changed),2026).summary.shortlist.length,0);
  }
  assert.equal(review(makeReport([{...games[0],series:null}]),2026).summary.shortlist.length,0);
});
test('CSV neutralizes spreadsheet formulas and preserves delimiters inside quoted names',()=>{
  assert.equal(csv([[' =1+1','a";b']]),'\uFEFF"\' =1+1";"a"";b"\r\n');
});

test('repair list includes only unresolved slots, never an extra download',()=>{
  const games=classify([a,b],local([[128,'1',null],[0,'2','2']]),new Map());
  const {repairs,gaps}=review(makeReport(games),2026);
  assert.equal(gaps.length,1);
  assert.equal(repairs.length,2);
  assert.deepEqual(repairs[1].slice(3,5),[128,'1']);
});
