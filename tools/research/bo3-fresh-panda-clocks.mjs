import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase, PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {sha} from './bo3-premier-details.mjs';

const iso = seconds => new Date(seconds * 1000).toISOString();
const origin = '2000-01-01T00:00:00.000Z';
const horizon = '2100-01-01T00:00:00.000Z';

// Counts alone prove the entire batch ended before, or began after, the interval.
// Unknown or missing IDs cannot contribute to the disjoint counts.
export async function disjoint(ids, lo, hi, count) {
  assert(ids.length && ids.every(id => /^[1-9]\d*$/.test(id)) && lo <= hi);
  const base = {'filter[id]':ids.join(','),per_page:'1'};
  const earlier = await count({...base,'range[end_at]':origin + ',' + iso(lo-1)});
  const later = await count({...base,'range[begin_at]':iso(hi+1) + ',' + horizon});
  assert(earlier + later <= ids.length, 'invalid disjoint time counts');
  return earlier + later === ids.length;
}
export async function checkPandaClocks(meetings, groups, count) {
  const held = new Set();
  const ordered = groups.toSorted((a,b) => a.start-b.start);
  const batches = [];
  for(let i=0; i<meetings.length; i+=80) batches.push(meetings.slice(i,i+80));
  async function scan(ids, ranges) {
    const lo = Math.min(...ranges.map(r => r.start)), hi = Math.max(...ranges.map(r => r.end));
    if (await disjoint(ids, lo, hi, count)) return;
    if (ids.length > 1) {
      const mid = Math.floor(ids.length/2);
      await scan(ids.slice(0,mid),ranges);
      await scan(ids.slice(mid),ranges);
    } else if (ranges.length > 1) {
      const mid = Math.floor(ranges.length/2);
      await scan(ids,ranges.slice(0,mid));
      await scan(ids,ranges.slice(mid));
    } else held.add(ranges[0].series);
  }
  for (const batch of batches) await scan(batch,ordered);
  return [...held].sort();
}
export function periods(rows) {
  const groups = Object.groupBy(rows.filter(r => /^[1-9]\d*$/.test(r.series)), r => r.series);
  return Object.entries(groups).map(([series,maps]) => ({series,
    start:Math.min(...maps.map(m => m.start_time)),end:Math.max(...maps.map(m => m.start_time+m.duration))}));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [registryPath,metaPath,cacheDir,out] = process.argv.slice(2);
  const registry = JSON.parse(await readFile(registryPath)), meta = JSON.parse(await readFile(metaPath));
  const db = createDatabase(process.env.DATABASE_URL);
  const budget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
  const receipts = {};
  async function count(params) {
    const url = new URL('https://api.pandascore.co/dota2/matches');
    url.search = new URLSearchParams(params);
    const key = sha(url.href), path = cacheDir + '/' + key + '.json';
    let receipt;
    try { receipt = JSON.parse(await readFile(path)); }
    catch(error) {
      if(error.code !== 'ENOENT') throw error;
      await budget.beforeRequest();
      const res = await fetch(url,{method:'HEAD',headers:{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},
        redirect:'error',signal:AbortSignal.timeout(30000)});
      const remaining = res.headers.get('x-rate-limit-remaining');
      await budget.observe(res.status,retryAfterMilliseconds(res.headers.get('retry-after'),Date.now()),
        remaining !== null && /^\d+$/.test(remaining) ? Number(remaining) : null);
      const header = res.headers.get('x-total');
      assert(res.ok && /^\d+$/.test(header), 'PandaScore HEAD status '+res.status+' total='+header);
      receipt = {params,total:Number(header),fetchedAt:new Date().toISOString()};
      await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
    }
    assert.deepEqual(receipt.params,params);
    receipts[JSON.stringify(params)] = receipt;
    return receipt.total;
  }
  try {
    const meetings = registry.inventory.pandaScoreMeetingIds;
    // A vanished/unknown meeting cannot be dated by this API. Stop before recursive expansion.
    for(let i=0; i<meetings.length; i+=80) {
      const batch = meetings.slice(i,i+80);
      assert.equal(await count({'filter[id]':batch.join(','),per_page:'1'}),batch.length,'Missing registered PandaScore meeting');
    }
    const held = await checkPandaClocks(meetings,periods(JSON.parse(meta.body).rows),count);
    await writeFile(out, JSON.stringify({format:'bo3-fresh-panda-clocks-v1',held,receipts})+'\n',{flag:'wx'});
    console.log({held,count:Object.keys(receipts).length});
  } finally {await db.destroy();}
}
