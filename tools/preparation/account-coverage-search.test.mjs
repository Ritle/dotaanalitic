import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {discoveryEndpoint,discoveryKey} from '../../packages/ingestion/dist/index.js';
import {coverageInventory} from './account-coverage.mjs';
import {cachedSearchReport,searchSelection,searchSampleReport} from './account-coverage-search.mjs';

const now='2026-01-02T10:00:00.000Z';
const roster=(stage='1',base=1000)=>({stage,team:'10',players:['Alpha','Bravo','Charlie','Delta','Echo'].map((name,i)=>({
  name,id:String(base+i),links:0,account:null
}))});
const response=(query,players,fetchedAt=now)=>{
  const rawBody=JSON.stringify(players.map(([account_id,personaname])=>({account_id,personaname})));
  return {source_key:discoveryKey(query),fresh:true,observation:{rawBody,source:{endpoint:discoveryEndpoint(query),
    payloadSha256:createHash('sha256').update(rawBody).digest('hex'),fetchedAt}}};
};
function run(stored,{rows=[roster()],reserved=[],sources={},prior=[],maps=[],pro=[]}={}){
  const local={history:new Map(rows.map(r=>[r.stage+':'+r.team,{accounts:maps}])),
    lookups:new Map(prior.map(id=>[id,[{id:'333'}]]))};
  const inventory=coverageInventory(rows,sources,reserved);
  return cachedSearchReport(searchSelection(rows,inventory.missing,local),inventory,stored,
    async ids=>new Set(ids.filter(id=>pro.includes(id))),now);
}

test('a sole visible account can hide a second exact match with local pro maps',async()=>{
  const noise=Array.from({length:24},(_,i)=>[i+10,'Other']);
  const report=await run([response('Alpha',[[1,'Alpha'],...noise,[2,'Ａlpha'],[2,'Alpha']])],{pro:['2']});
  assert.equal(report.current.falseSingle,1);
  assert.equal(report.current.hiddenPro,1);
  assert.equal(report.current.visibleWithPro,0);
  assert.equal(report.current.exact.multiple,1);
  assert.equal(report.current.exact.onlyOneWithPro,1);
  assert.equal(report.current.exactAccounts,2);
  assert.equal(report.current.visibleExactAccounts,1);
  assert.equal(report.current.reviewable,0);
  assert.doesNotMatch(JSON.stringify(report),/Alpha|Other|search\?|account_id|personaname/);
});

test('one exact match with pro evidence stays a hint and collisions are excluded',async()=>{
  const stored=[response('Alpha',[[1,'Alpha']]),response('Bravo',[[2,'Bravo']]),
    response('Charlie',[[2,'Charlie']]),response('Delta',[[3,'Delta']]),response('Echo',[[4,'Echo']])];
  const r=await run(stored,{reserved:['3'],pro:['1','2','3']});
  assert.equal(r.current.exact.single,5);
  assert.equal(r.current.exact.occupiedOrRepeated,3);
  assert.equal(r.current.reviewable,1);
  assert.equal(r.current.exact.withPro,4);
});

test('a name variant in the first 25 is not an exact hit from the full response',async()=>{
  const noise=Array.from({length:24},(_,i)=>[i+10,'Other']);
  const r=await run([response('Alpha',[[1,'Alpha.one'],...noise,[2,'Alpha']])],{pro:['1']});
  assert.equal(r.current.exact.single,1);
  assert.equal(r.current.exact.withPro,0);
  assert.equal(r.current.visibleWithPro,1);
  assert.equal(r.current.allExactHidden,1);
  assert.equal(r.current.falseSingle,0);
  assert.equal(r.current.reviewable,0);
});

test('pro activity outside every name match contributes only to the full response count',async()=>{
  const r=await run([response('Alpha',[[1,'Unrelated'],[2,'Alpha']]),
    response('Bravo',[[1,'Unrelated']]),response('Charlie',[])],{pro:['1']});
  assert.equal(r.current.distinctAccounts,2);
  assert.equal(r.current.distinctWithPro,1);
  assert.equal(r.current.exact.withPro,0);
  assert.equal(r.current.visibleWithPro,0);
  assert.equal(r.current.reviewable,0);
  assert.equal(r.current.empty,1);
});

test('a missing cache entry is not a negative search result',async()=>{
  const inventory=coverageInventory([roster()],{});
  const plan=searchSelection([roster()],inventory.missing,
    {history:new Map([['1:10',{accounts:[]}]]),lookups:new Map()});
  const report=await cachedSearchReport(plan,inventory,[],()=>assert.fail('unexpected lookup'),now);
  assert.equal(report.eligible,5);
  assert.equal(report.current.checked,0);
  assert.equal(report.current.exact.none,0);
  assert.equal(report.archive.checked,0);
});

test('catalogue and map hints, reused players and unsuitable names are not additional searches',async()=>{
  const a=roster(),b=roster('2');
  for(const row of [a,b])row.players[4].name='https://invalid.example';
  const maps=[{account:{id:'3',name:'Charlie'},nameAtMatch:null,matchId:'12',startedAt:now,maps:1}];
  const r=await run([response('Alpha',[[1,'Alpha']]),response('Delta',[])],
    {rows:[a,b],sources:{local:[{account:'1',names:['Alpha']}]},prior:['1001'],maps});
  assert.equal(r.withoutHints,2);
  assert.equal(r.eligible,1);
  assert.equal(r.sampleCached,1);
  assert.equal(r.current.checked,1);
  assert.equal(r.current.exact.none,1);
});

test('expired, tampered, future and misbound observations cannot supply current hints',async()=>{
  const stale=response('Alpha',[[1,'Alpha']],'2026-01-02T09:00:00.000Z');
  const corrupt=response('Bravo',[]);corrupt.observation.rawBody+=' ';
  const wrong=response('Delta',[]);wrong.source_key=discoveryKey('Echo');
  const future=response('Charlie',[],'2026-01-02T10:00:00.001Z');
  const r=await run([stale,corrupt,wrong,future],{pro:['1']});
  assert.equal(r.invalid,3);
  assert.equal(r.staleMatches,1);
  assert.equal(r.archive.checked,1);
  assert.equal(r.archive.exact.withPro,1);
  assert.equal(r.current.checked,0);
  assert.equal(r.sampleCached,0);
});

test('the eight-player sample is stable across input order and excludes shared nicknames',async()=>{
  const rows=[roster(),roster('2',2000),roster('3',3000)];
  for(const row of rows.slice(1))for(const p of row.players.slice(1))p.name+=row.stage;
  const stored=rows[0].players.map(p=>response(p.name,[]));
  const a=await run(stored,{rows}),b=await run(stored,{rows:rows.reverse()});
  assert.equal(a.eligible,12);
  assert.equal(a.selected,8);
  assert.equal(a.current.checked,4);
  assert.deepEqual(a,b);
});

test('live mode only sends the selected eight names and reports exact pro evidence without identifiers',async()=>{
  const queries=Array.from({length:12},(_,i)=>'private'+i);
  const requested=[];
  const sample=await searchSampleReport({withoutHints:12,queries},{claimed:new Map(),taken:new Set()},
    async(key,query)=>{
      assert.equal(key,discoveryKey(query));
      requested.push(query);
      return response(query,[[requested.length,query]],new Date().toISOString()).observation;
    },async ids=>{
      assert.equal(ids.length,8);
      return new Set(['1']);
    });
  assert.deepEqual(requested,queries.slice(0,8));
  assert.equal(sample.selected,8);
  assert.equal(sample.current.checked,8);
  assert.equal(sample.current.reviewable,1);
  assert.equal(sample.failure,null);
  assert.equal(sample.deferred,0);
  assert.doesNotMatch(JSON.stringify(sample),/private|search\?|account_id|personaname/);
});

test('live source failure, stale or misbound responses stop the sample without counting a miss',async()=>{
  for(const failure of ['quota','expired','wrong']){
    const calls=[];
    const sample=await searchSampleReport({withoutHints:3,queries:['alpha','bravo','charlie']},
      {claimed:new Map(),taken:new Set()},async(_,query)=>{
        calls.push(query);
        if(query==='alpha')return response(query,[],new Date().toISOString()).observation;
        if(failure==='quota')throw Error('source_rate_limited');
        return failure==='expired'?response(query,[],'2020-01-01T00:00:00.000Z').observation:
          response('other',[],new Date().toISOString()).observation;
      },()=>assert.fail('unexpected lookup'));
    assert.deepEqual(calls,['alpha','bravo']);
    assert.equal(sample.current.checked,1);
    assert.equal(sample.current.exact.none,1);
    assert.equal(sample.failure,'source_unavailable');
    assert.equal(sample.deferred,1);
  }
});
