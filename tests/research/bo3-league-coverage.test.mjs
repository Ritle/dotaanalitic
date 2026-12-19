import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {sha} from '../../tools/research/research-inputs.mjs';
import {leagueQuery,parseLeague,comparePage,coverage} from '../../tools/research/bo3-vps/league-coverage.mjs';

const league='8',cutoff='2026-01-01T00:00:00.000Z',fetchedAt='2026-01-02T00:00:00.000Z';
const games=[['9007199254740993',100,'0',null,null],['2',110,null,'4',null],
  ['3',120,'11','5','6'],['4',130,'11','6','5']];
function receipt(rows=games,n=rows.length) {
  const body=JSON.stringify({rowCount:1,err:null,rows:[{n,games:rows}]});
  return {query:leagueQuery(league,cutoff),body,sha256:sha(body),fetchedAt};
}
function page(rows=games) {
  const rawBody=JSON.stringify(rows.map(([match_id,start_time,series_id,radiant_team_id,dire_team_id])=>
    ({match_id,start_time,series_id,radiant_team_id,dire_team_id,leagueid:league,radiant_win:true,duration:20})));
  return {source:{provider:'opendota',endpoint:'/leagues/8/matches',fetchedAt,payloadSha256:sha(rawBody)},rawBody};
}
const parse=r=>parseLeague(r,league,cutoff);

test('league discovery retains unnumbered maps and both missing teams, never invents series or outputs labels',()=>{
  const rows=parse(receipt());
  assert.equal(rows[0].map,games[0][0]);
  assert.equal(rows[0].series,null);
  assert.equal(rows[1].series,null);
  comparePage(rows,page([...games].reverse()),league,cutoff);
  const local=[{map:'3',league,start:120,complete:true,pro:true,known:8}];
  const r=coverage(rows,league,local,new Set(['2']));
  assert.deepEqual(r.totals,{maps:4,accepted:1,full:0,absent:2,receiptOnly:1,review:0,localOnly:0});
  assert.equal(r.incompleteSeries,1);
  assert.deepEqual(r.maps.map(m=>m.status),['absent','receipt_only','accepted','absent']);
  assert.doesNotMatch(JSON.stringify(r),/radiant_win|duration|score/);
});

test('rejects duplicate IDs, truncated rows, wrong league, source drift and cutoff leakage',()=>{
  const r=receipt();
  for(const x of [receipt([...games,games[0]]),receipt(games,6),receipt([['1',Date.parse(cutoff)/1000,null,null,null]]),
    receipt([['1',1,'0','7','7']]),{...r,fetchedAt:'2025-01-01T00:00:00.000Z'},{...r,body:r.body+' '},
    {...r,query:r.query+' '}])assert.throws(()=>parse(x));
  assert.throws(()=>leagueQuery('1 OR true',cutoff));
  assert.match(r.query,/m.start_time\+m.duration<1767225600$/);
  for(const p of [page(games.slice(1)),page([...games,games[0]]),page([...games.slice(0,3),['4',130,'11','5','6']]),
    {...page(),rawBody:'[]'}])assert.throws(()=>comparePage(parse(r),p,league,cutoff));
  assert.throws(()=>comparePage(parse(r),page(),'9',cutoff));
});

test('does not count conflicting, partial, non-pro, or unlisted local maps as accepted',()=>{
  const ok={map:'3',league,start:120,complete:true,pro:true,known:10};
  const rows=parse(receipt());
  for(const delta of [{start:1},{league:'7'},{complete:false},{pro:null},{pro:false}]) {
    const report=coverage(rows,league,[{...ok,...delta},{...ok,map:'12'}],new Set());
    assert.equal(report.totals.review,1);
    assert.equal(report.totals.localOnly,1);
    assert.equal(report.totals.accepted,0);
  }
  assert.equal(coverage(rows,league,[ok],new Set()).totals.full,1);
  assert.equal(coverage([],league,[],new Set()).totals.maps,0);
});

test('verified qualifiers are counted once separately, never upgraded to local pro maps',()=>{
  const rows=parse(receipt()),local=[{map:'3',league,start:120,complete:true,pro:true,known:10}];
  const qualifiers=rows.slice(2).map(row=>({...row,stage:'12',sourceMap:row.map,tenAccounts:true}));
  const report=coverage(rows,league,local,new Set(),qualifiers);
  assert.deepEqual(report.catalogue,{matched:2,alsoAccepted:1,only:1,onlyWithTenAccounts:1,conflict:0,absentFromBoth:2});
  assert.equal(report.totals.absent,3);
  assert.equal(report.maps[3].stage,'12');
  assert.equal(report.maps[1].stage,null);
  for(const delta of [{sourceMap:'7'},{series:'12'},{start:131},{radiant:'5'},{dire:'6'}]){
    const changed=coverage(rows,league,local,new Set(),[{...qualifiers[1],...delta}]);
    assert.equal(changed.catalogue.conflict,1);
    assert.equal(changed.catalogue.only,0);
    assert.equal(changed.maps[3].stage,null);
  }
  assert.throws(()=>coverage(rows,league,local,new Set(),[...qualifiers,qualifiers[0]]));
});

test('recorded 20359 gap lists are disjoint and the copy gained only the two reviewed maps',async()=>{
  const path=new URL('../../docs/evidence/s3-09-league-20359.json',import.meta.url);
  const r=JSON.parse(await readFile(path));
  const missing=[...Object.values(r.absentWithSeries).flat(),...r.absentWithoutSeries];
  assert.equal(missing.length,r.catalogue.absentFromBoth);
  assert.equal(r.onlyCatalogue.length,r.catalogue.only);
  const all=[...missing,...r.onlyCatalogue];
  assert.equal(new Set(all).size,all.length);
  assert.equal(all.length,r.totals.absent);
  assert.equal(r.totals.maps,r.totals.accepted+all.length);
  assert.deepEqual(r.trial.changedOnTrial,['9040847637','9040939236']);
  assert(r.trial.changedOnTrial.every(map=>r.absentWithoutSeries.includes(map)));
  assert.equal(r.trial.totals.accepted,r.totals.accepted+2);
  assert.equal(r.trial.catalogue.only,r.catalogue.only);
  assert(r.trial.repeatUnchanged);
  for(const entry of r.trial.details)assert.equal(entry.known+entry.gaps.length,10);
});
