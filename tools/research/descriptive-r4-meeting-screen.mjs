// Only clock bounds and provider counts. No scores, teams or match payloads.
import assert from 'node:assert/strict';

export const positiveId = value => typeof value==='string' && /^[1-9]\d{0,18}$/.test(value);
export const unique = values => [...new Set(values)].sort();
const iso = seconds => new Date(seconds*1000).toISOString();

export function intervals(groups,rows) {
  const planned=groups.flatMap(g=>g.mapIds);
  assert.equal(unique(planned).length,planned.length,'duplicate target');
  assert.deepEqual(rows.map(m=>m.id).sort(),planned.sort(),'incomplete clocks');
  return groups.map(g=>{
    const maps=g.mapIds.map(id=>rows.find(m=>m.id===id));
    assert(maps.length && positiveId(g.series) && maps.every(m=>m.series===g.series &&
      m.league===g.league && Number.isSafeInteger(m.start_time) && m.start_time>0 &&
      Number.isSafeInteger(m.end_time) && m.end_time>m.start_time),'invalid map clock or series');
    return {series:g.series,start:Math.min(...maps.map(m=>m.start_time)),end:Math.max(...maps.map(m=>m.end_time))};
  }).sort((a,b)=>a.start-b.start);
}

// A complete page count is mandatory. Missing IDs cannot be assumed disjoint.
// Split time ranges before ID batches so unrelated gaps cost no per-ID requests.
export async function screen(meetings,periods,count) {
  assert(meetings.length && meetings.every(positiveId) && new Set(meetings).size===meetings.length);
  assert(periods.length && periods.every(p=>Number.isSafeInteger(p.start)&&p.end>p.start&&Number.isSafeInteger(p.end)));
  const risks=[], proofs=[];
  async function check(ids,spans) {
    const params={'filter[id]':ids.join(','),per_page:'1'};
    const lo=Math.min(...spans.map(p=>p.start)),hi=Math.max(...spans.map(p=>p.end));
    const earlier=await count({...params,'range[end_at]':'2000-01-01T00:00:00.000Z,'+iso(lo-1)});
    assert(Number.isSafeInteger(earlier)&&earlier>=0&&earlier<=ids.length,'invalid early count');
    const later=earlier===ids.length?0:await count({...params,'range[begin_at]':iso(hi+1)+',2100-01-01T00:00:00.000Z'});
    assert(Number.isSafeInteger(later)&&later>=0&&earlier+later<=ids.length,'invalid late count');
    if (earlier+later===ids.length) {
      proofs.push({ids:ids.length,meetingIds:ids,series:spans.map(p=>p.series),earlier,later});
      return;
    }
    if(spans.length>1) {
      // Split on the longest gap, including the months between tournaments.
      let at=1;
      for(let i=2;i<spans.length;i++)
        if(spans[i].start-spans[i-1].end>spans[at].start-spans[at-1].end) at=i;
      await check(ids,spans.slice(0,at));
      await check(ids,spans.slice(at));
    } else if(ids.length>1) {
      const mid=Math.floor(ids.length/2);
      await check(ids.slice(0,mid),spans);
      await check(ids.slice(mid),spans);
    } else risks.push({series:spans[0].series,meetingId:ids[0]});
  }
  const ordered=[...meetings].sort((a,b)=>a.length-b.length||a.localeCompare(b));
  for(let i=0;i<ordered.length;i+=80) {
    const ids=ordered.slice(i,i+80);
    const total=await count({'filter[id]':ids.join(','),per_page:'1'});
    assert.equal(total,ids.length,'missing or unverified meeting');
    await check(ids,periods);
  }
  return {risks,proofs};
}

// Sensitivity check only. Earlier meetings cannot enter an extension of the right edge.
// Replay the single observed exception without treating temporal proximity as identity.
export function delayedStart(proofs,spans,count) {
  const found=[];
  for(const proof of proofs) {
    if(!proof.later) continue;
    const subset=spans.filter(s=>proof.series.includes(s.series));
    const end=Math.max(...subset.map(s=>s.end));
    const filter=ids=>({'filter[id]':ids.join(','),per_page:'1'});
    const later=ids=>count({...filter(ids),'range[begin_at]':iso(end+7201)+',2100-01-01T00:00:00.000Z'});
    const original=proof.meetingIds;
    const delta=proof.later-later(original);
    if(delta===0) continue;
    assert(delta===1 && subset.length===1,'unexpected delay overlap');
    const [span]=subset;
    const probe=ids=>count({...filter(ids),'range[begin_at]':iso(end+1)+','+iso(end+7200)});
    assert.equal(probe(original),1);
    let ids=original;
    while(ids.length>1) {
      const mid=Math.floor(ids.length/2);
      const left=ids.slice(0,mid);
      const n=probe(left);
      assert(n===0||n===1);
      if(ids===original) {
        const early=count({...filter(left),'range[end_at]':'2000-01-01T00:00:00.000Z,'+iso(span.start-1)});
        assert.equal(n,left.length-early-later(left));
      }
      ids=n?left:ids.slice(mid);
    }
    assert.equal(probe(ids),1);
    found.push({series:span.series,meetingId:ids[0]});
  }
  return found;
}
