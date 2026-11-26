import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {createProviderRuntime,parseSource} from '../../packages/ingestion/dist/index.js';

export const sha = value => createHash('sha256').update(value).digest('hex');
export async function pinned(path,digest){
  const bytes=await readFile(path); assert.equal(sha(bytes),digest,path); return JSON.parse(bytes);
}
export async function premierScope(){
  const source=await pinned('docs/evidence/s3-09-bo3-shortfall-source.json','bec7c63e30807fc168b678247aafc4255bdb591a2908a3adedde93991da21f62');
  assert.equal(sha(source.body),source.sha256);
  const rows=JSON.parse(source.body).rows; assert.equal(new Set(rows.map(r=>r.match_id)).size,10);
  return rows;
}
export function replayDetail(witness,receipt){
  const {projection,source,projectionSha256}=receipt,rawBody=JSON.stringify(projection);
  assert.equal(source.provider,'opendota'); assert.equal(source.endpoint,'/matches/'+witness.match_id);
  assert.equal(source.knownAt,null);assert.match(source.payloadSha256,/^[0-9a-f]{64}$/);
  assert.equal(sha(rawBody),projectionSha256);
  const observation={rawBody,data:projection,source:{...source,payloadSha256:projectionSha256,
    adapterVersion:'bo3-premier-projection-v1',attempts:0}};
  const parsed=parseSource(observation,witness.match_id), m=parsed.match;
  assert.deepEqual(parsed.issues,[]);assert(m && typeof m.radiant_win==='boolean');
  assert.equal(m.lobby_type,1);assert.equal(m.match_id,witness.match_id);
  assert.equal(String(m.series_id),witness.series_id);assert.equal(String(m.leagueid),witness.leagueid);
  assert.equal(m.radiant_team_id,witness.radiant_team_id);assert.equal(m.dire_team_id,witness.dire_team_id);
  assert.equal(m.start_time,witness.start_time);assert.equal(m.duration,witness.duration);
  assert(Date.parse(source.fetchedAt)>(m.start_time+m.duration)*1000);
  const slots=m.players.map(p=>({slot:p.player_slot,account:p.account_id})).sort((a,b)=>a.slot-b.slot);
  assert.deepEqual(slots,witness.players);
  return observation;
}
async function capture(out){
  const rows=await premierScope(), dir='.tools/bo3-premier-details-v1';
  await mkdir(dir,{recursive:true});
  const runtime=createProviderRuntime(process.env,24),details=[];
  try{
    for(const row of rows){
      const path=dir+'/'+row.match_id+'.json';
      let receipt;
      try{receipt=JSON.parse(await readFile(path,'utf8'));}catch(e){
        if(e.code!=='ENOENT')throw e;
        const load=()=>runtime.client.getMatchSource(row.match_id);
        let observation;
        try{observation=await load();}catch(error){
          if(error.code!=='source_rate_limited'||!(error.retryAfterMs>0&&error.retryAfterMs<=60000))throw error;
          await wait(error.retryAfterMs+100);observation=await load();
        }
        assert.equal(sha(observation.rawBody),observation.source.payloadSha256);
        const parsed=parseSource(observation,row.match_id);
        assert.deepEqual(parsed.issues,[]);assert(parsed.match);
        receipt={source:observation.source,projection:parsed.projection,projectionSha256:sha(JSON.stringify(parsed.projection))};
        replayDetail(row,receipt);await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
      }
      replayDetail(row,receipt);details.push(receipt);
    }
  }finally{await runtime.close();}
  await writeFile(out,JSON.stringify({format:'bo3-premier-map-details-v1',details})+'\n',{flag:'wx'});
  console.log({maps:details.length});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [out,...extra]=process.argv.slice(2);assert(out&&!extra.length);await capture(out);
}
