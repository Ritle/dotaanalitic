import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';

export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function captureMapResults(ids,dir) {
  assert(ids.length && new Set(ids).size===ids.length && ids.every(id=>/^[1-9]\d*$/.test(id)));
  const sorted=ids.toSorted((a,b)=>Number(a)-Number(b)),rows=[],sources=[];
  await mkdir(dir,{recursive:true});
  for(let offset=0;offset<sorted.length;offset+=150){
    const batch=sorted.slice(offset,offset+150);
    const query='SELECT match_id::text,leagueid,series_id::text,start_time,duration,radiant_team_id::text,dire_team_id::text,radiant_win FROM matches WHERE match_id IN ('+batch.join(',')+') ORDER BY match_id';
    const path=dir+'/'+hash(query)+'.json';
    let receipt;
    try {receipt=JSON.parse(await readFile(path));} catch(error) {
      if(error.code!=='ENOENT')throw error;
      const url=new URL('https://api.opendota.com/api/explorer');
      url.searchParams.set('sql',query);
      const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});
      assert.equal(res.status,200,'OpenDota HTTP '+res.status+' Retry-After '+res.headers.get('retry-after'));
      const body=await res.text();
      receipt={query,body,sha256:hash(body),fetchedAt:new Date().toISOString()};
      const parsed=JSON.parse(body);
      assert(!parsed.err && parsed.rowCount===batch.length,'Incomplete provider response');
      await writeFile(path,JSON.stringify(receipt),{flag:'wx'});
      await sleep(1200);
    }
    assert.equal(receipt.query,query);assert.equal(hash(receipt.body),receipt.sha256);
    const parsed=JSON.parse(receipt.body);
    assert(!parsed.err);assert.deepEqual(parsed.rows.map(m=>m.match_id),batch);
    assert(parsed.rows.every(m=>typeof m.radiant_win==='boolean'));
    rows.push(...parsed.rows);sources.push({query,sha256:receipt.sha256,fetchedAt:receipt.fetchedAt});
  }
  return {rows,sources};
}
