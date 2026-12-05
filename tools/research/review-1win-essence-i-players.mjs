import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {readQualifierStratz,verifyQualifierMap} from '../../apps/worker/dist/qualifier-sources.js';
import inventory from '../../docs/evidence/1win-essence-i-map-inventory.json' with {type:'json'};

const [output]=process.argv.slice(2);
assert(output && process.argv.length===3,'expected new report path');
const bytes=await readFile('.tools/1win-19656-valve-dec05.json');
assert.equal(createHash('sha256').update(bytes).digest('hex'),inventory.valveSha256);
const series=JSON.parse(bytes).series_infos;
assert.deepEqual(series.map(s=>({seriesId:String(s.series_id),mapIds:s.match_ids})),inventory.series);
const directory='.tools/1win-essence-i-player-protocols';
await mkdir(directory,{recursive:true});
async function cached(key,load){
  const file=directory+'/'+key+'.json';
  try{return JSON.parse(await readFile(file,'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const result=await load();
  await writeFile(file,JSON.stringify(result),{flag:'wx',mode:0o600});
  return result;
}
const runtime=createProviderRuntime(process.env,200);
const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
const maps=[],appearances=new Map();
try{
  for(const s of series){
    for(const id of s.match_ids){
      const od=await cached(id+'-od',async()=>{
        const {data,source}=await runtime.client.getMatch(id);
        return {data,sha:source.payloadSha256,fetchedAt:source.fetchedAt};
      });
      const native=await cached(id+'-stratz',async()=>{
        assert(token,'missing STRATZ token');
        for(let attempt=0;;attempt++){
          try{return await readQualifierStratz(runtime.db,token,id);}
          catch(error){
            if(error.reason==='missing_source')return {issue:'missing_stratz_protocol',fetchedAt:new Date().toISOString()};
            if(attempt>=3||error.reason!=='rate_limited'||error.retryAfterMs>65000)throw error;
            await delay(Math.max(1000,error.retryAfterMs+150));
          }
        }
      });
      const row={id,seriesId:String(s.series_id),odSha:od.sha,stratzSha:native.sha,
        odFetchedAt:od.fetchedAt,stratzFetchedAt:native.fetchedAt,slots:[]};
      maps.push(row);
      if(native.issue){row.issue=native.issue;continue;}
      try{
        assert(!od.data.series_id||od.data.series_id===String(s.series_id));
        assert.deepEqual([od.data.radiant_team_id,od.data.dire_team_id].sort(),[s.team_id_1,s.team_id_2].map(String).sort());
        verifyQualifierMap(od.data,native.map,inventory.leagueId,id,new Date(0),new Date(od.fetchedAt),od.fetchedAt);
      }catch(error){row.issue=error.reason??'valve_membership_conflict';continue;}
      for(const player of od.data.players??[]){
        const other=native.map.players?.find(p=>p.playerSlot===player.player_slot);
        if(!player.account_id||!other?.steamAccountId||String(other.steamAccountId)!==player.account_id)continue;
        row.slots.push({slot:player.player_slot,account:player.account_id});
        if(!appearances.has(player.account_id))appearances.set(player.account_id,new Set());
        appearances.get(player.account_id).add(id);
      }
      if(row.slots.length!==10)row.issue='incomplete_slots';
    }
  }
  const players=await runtime.db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const accounts=[...appearances.keys()];
    const evidence=await readAccountEvidence(tx,accounts);
    const grouped=new Map();
    for(const account of accounts){
      const {playerId,status}=resolveIdentity(evidence.filter(e=>e.externalAccountId===account),account,null);
      const key=playerId??'account-'+account;
      const row=grouped.get(key)??{playerId,status,accounts:[],mapIds:[],ambiguousMaps:[]};
      row.accounts.push(account);
      for(const id of appearances.get(account)){
        if(row.mapIds.includes(id))row.ambiguousMaps.push(id);
        else row.mapIds.push(id);
      }
      grouped.set(key,row);
    }
    const names=(await sql`SELECT id,nickname FROM players WHERE id=ANY(${[...grouped.values()].flatMap(r=>r.playerId?[r.playerId]:[])}::bigint[])`.execute(tx)).rows;
    return [...grouped.values()].map(({mapIds,...r})=>({...r,name:names.find(n=>n.id===r.playerId)?.nickname??null,
      maps:mapIds.filter(id=>!r.ambiguousMaps.includes(id)).length})).sort((a,b)=>b.maps-a.maps||a.accounts[0].localeCompare(b.accounts[0]));
  });
  assert.equal(maps.length,inventory.confirmedMapIds);
  const report={checkedAt:new Date().toISOString(),league:inventory.leagueId,valveSha256:inventory.valveSha256,maps,players};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log({maps:maps.length,complete:maps.filter(m=>m.slots.length===10).length,accounts:appearances.size,
    linked:players.filter(p=>p.playerId).length,openDotaRequests:runtime.client.requestsUsed});
}finally{await runtime.close();}
