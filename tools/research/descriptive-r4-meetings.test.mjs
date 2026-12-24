import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {intervals,screen,delayedStart} from './descriptive-r4-meeting-screen.mjs';
import {classify,replayCounts} from './descriptive-r4-meetings.mjs';
import {sha} from './research-inputs.mjs';

// Synthetic intervals, including a break between maps in one series.
const start=1700000000;
const clock=(a,b,series='1')=>({series,start:start+a,end:start+b});
const group={series:'1',league:'19944',mapIds:['1','2'],status:'review_edition'};
const first={id:'1',series:'1',league:'19944',start_time:start,end_time:start+10};
const last={...first,id:'2',start_time:start+30,end_time:start+50};

function counter(meetings) {
  return params=>{
    const ids=params['filter[id]'].split(',');
    assert(ids.length<=80);
    return ids.filter(id=>{
      const m=meetings[id];
      if(!m)return false;
      for(const [key,field] of [['range[begin_at]','start'],['range[end_at]','end']]) {
        if(!params[key])continue;
        const [from,to]=params[key].split(',').map(d=>Date.parse(d)/1000);
        if(!(from<=m[field] && m[field]<=to))return false;
      }
      return true;
    }).length;
  };
}

test('membership uses the entire series in either map order and rejects missing clocks',()=>{
  assert.deepEqual(intervals([group],[last,first]),[clock(0,50)]);
  for(const rows of [[first],[last,last],[first,{...last,series:'2'}],[first,{...last,league:'3'}],
    [first,{...last,end_time:last.start_time}],[first,{...last,start_time:null}]])
    assert.throws(()=>intervals([group],rows));
  assert.throws(()=>intervals([group,group],[first,last]));
});
test('both endpoints, breaks inside a series and unknown times prevent clearance',async()=>{
  const data={1:clock(-3,-1),2:clock(-2,0),3:clock(20,25),4:clock(50,60),5:clock(51,60),6:{}};
  const {risks}=await screen(Object.keys(data),[clock(0,50)],counter(data));
  assert.deepEqual(risks.map(r=>r.meetingId),['2','3','4','6']);
});
test('gaps between series are disjoint, risks in a second batch stay with that series',async()=>{
  const data=Object.fromEntries(Array.from({length:80},(_,i)=>[i+1,clock(11,19)]));
  data['9100000000000000001']=clock(23,25);
  const {risks,proofs}=await screen(Object.keys(data),[clock(0,10),clock(20,30,'2')],counter(data));
  assert.deepEqual(risks,[{series:'2',meetingId:'9100000000000000001'}]);
  assert.equal(proofs.reduce((n,p)=>n+p.ids*p.series.length,0),161);
});
test('a later start exactly two hours past the end is a diagnostic only',async()=>{
  const spans=[clock(0,50)];
  const data={1:clock(-20,-2),2:clock(7251,7900),3:clock(7250,8000)};
  const {proofs,risks}=await screen(Object.keys(data),spans,counter(data));
  assert.deepEqual(risks,[]);
  assert.deepEqual(delayedStart(proofs,spans,counter(data)),[{series:'1',meetingId:'3'}]);
  assert.throws(()=>delayedStart(proofs,spans,counter({...data,2:clock(60,100)})),/unexpected delay/);
});
test('empty IDs, duplicates, missing IDs and impossible counts stop the check',async()=>{
  for(const ids of [[],['1','1'],['1','2'],['not-an-id']])
    await assert.rejects(screen(ids,[clock(0,50)],counter({1:clock(1,2)})));
  const totals=[2,1,2];
  await assert.rejects(screen(['1','2'],[clock(0,50)],()=>totals.shift()),/late count/);
});
test('the cutoff applies to the whole EPL series and a meeting risk takes precedence',()=>{
  const w={until:new Date((start+10)*1000).toISOString(),name:'development_test'};
  assert.equal(classify(group,clock(0,9),w,[]),'hold_h3');
  assert.equal(classify(group,clock(9,11),w,[]),'hold_h3');
  assert.equal(classify(group,clock(10,11),w,[]),'preview');
  assert.equal(classify(group,clock(10,11),w,[{series:'1'}]),'hold_meeting');
});
test('replay rejects changed parameters, duplicate or unconsumed observations and stale counts',()=>{
  const at='2026-12-24T12:00:00.000Z',receipt=[sha('{}'),0,at];
  const replay=counts=>replayCounts({registry:{before:at,after:at},head:{counts}});
  const r=replay([receipt]);
  assert.throws(()=>r.count({per_page:'1'}),/missing/);
  assert.throws(()=>r.complete(),/unused/);
  assert.equal(r.count({}),0);
  r.complete();
  assert.throws(()=>replay([receipt,receipt]),/invalid/);
  assert.throws(()=>replay([[receipt[0],0,'2026-12-23T12:00:00Z']]),/outside/);
});
test('frozen review keeps all deferred series and unconfirmed aliases outside the preview',async()=>{
  const read=async n=>JSON.parse(await readFile(new URL('../../docs/evidence/descriptive-r4-'+n+'-20261224.json',import.meta.url)));
  const r=await read('meetings'),h=await read('history');
  const ids=r.decisions.flatMap(d=>d.mapIds).sort();
  assert.deepEqual(ids,h.groups.filter(g=>g.status!=='hold').flatMap(g=>g.mapIds).sort());
  assert.equal(r.checkedMeetings.count,860);
  assert.equal(r.disjointPairs,12900);
  assert.equal(r.delayCheck.extraRequests,15);
  assert.equal(r.delayCheck.meetingId,'1806970');
  assert.equal(r.delayCheck.series,'1167802');
  assert.equal(r.delayCheck.otherSeries,'1167834');
  assert.deepEqual(r.risks,[]);
  assert.equal(r.preview.openDotaSeriesIds.length,14);
  assert.equal(r.preview.mapIds.length,34);
  assert.deepEqual(ids.filter(id=>!r.preview.mapIds.includes(id)),['9074237061','9074292923','9074378722']);
  assert.deepEqual(r.preview.pandaScoreMeetingIds,[]);
  assert.equal(r.decisions.filter(g=>g.hint).length,5);
  assert(r.decisions.every(g=>!g.hint||(!g.hint.confirmed && g.hint.startWithin15m && g.hint.endOver15Through120mLater)));
  assert(!r.registrationAllowed && !r.protocolReadAllowed && !r.publicationAllowed);
});
