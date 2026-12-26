import {createHash} from 'node:crypto';
import {z} from 'zod';
import {RoleProfileSourceError,type RoleProfileBudget} from '@dota/ingestion';
import type {RoleMap,RoleObservation} from './account-role-contract.js';
const int=z.number().int().safe();
const responseSchema=z.object({data:z.record(z.string(),z.object({id:int.positive(),startDateTime:int.positive(),leagueId:int.positive(),
 players:z.array(z.object({steamAccountId:int.positive().max(4294967295),heroId:int.positive(),isRadiant:z.boolean(),position:z.enum(['POSITION_1','POSITION_2','POSITION_3','POSITION_4','POSITION_5']).nullable()})).length(10)}).nullable()).optional(),errors:z.array(z.unknown()).optional()});
export function parseRoleMaps(text:string,requested:RoleMap[],fetchedAt:string):RoleObservation[]{
 const parsed=responseSchema.safeParse(JSON.parse(text));
 if(!parsed.success||!parsed.data.data||parsed.data.errors?.length)throw new RoleProfileSourceError('source_schema_invalid');
 const sha256=createHash('sha256').update(text).digest('hex');
 return requested.flatMap((map,i)=>{
  if(!Object.hasOwn(parsed.data.data!,'m'+i))throw new RoleProfileSourceError('source_schema_invalid');
  const raw=parsed.data.data!['m'+i];if(!raw)return [];
  if(String(raw.id)!==map.id||String(raw.leagueId)!==map.leagueId||raw.startDateTime*1000!==Date.parse(map.startedAt)||
   new Set(raw.players.map(p=>p.steamAccountId)).size!==10||raw.players.some(p=>!map.players.some(k=>k.accountId===String(p.steamAccountId)&&k.heroId===p.heroId&&(k.slot<128)===p.isRadiant)))return [];
  // A malformed same-side assignment is unknown, never repaired with a leftover position.
  const invalid=new Set([true,false].filter(side=>{const ps=raw.players.filter(p=>p.isRadiant===side),roles=ps.flatMap(p=>p.position?[p.position]:[]);return ps.length!==5||new Set(roles).size!==roles.length;}));
  return [{map,roles:raw.players.map(p=>({accountId:String(p.steamAccountId),rolePos:invalid.has(p.isRadiant)||p.position===null?null:Number(p.position.slice(-1))})),fetchedAt,sha256}];
 });
}
/** Bounded advisory cache only; owner decisions are stored separately on the authority. */
export class AccountRoleSource{
 private cache=new Map<string,{until:number;rows:RoleObservation[];reason:string|null}>();
 private pending=new Map<string,Promise<{rows:RoleObservation[];reason:string|null}>>();
 constructor(private token:string,private budget:RoleProfileBudget,private fetcher:typeof fetch=fetch){}
 async read(maps:RoleMap[]){
  if(maps.length===0)return {rows:[],reason:null};
  if(maps.length>20||new Set(maps.map(m=>m.id)).size!==maps.length||maps.some(m=>!/^\d+$/.test(m.id)))throw Error('invalid_role_batch');
  const key=createHash('sha256').update(JSON.stringify(maps)).digest('hex'),cached=this.cache.get(key);
  if(cached&&cached.until>Date.now())return cached;
  const inflight=this.pending.get(key);if(inflight)return inflight;
  const work=this.request(maps).then(result=>{
   if(this.cache.size>=128)this.cache.delete(this.cache.keys().next().value!);
   this.cache.set(key,{...result,until:Date.now()+(result.reason?60000:result.rows.length===maps.length?3600000:600000)});return result;
  }).finally(()=>this.pending.delete(key));
  this.pending.set(key,work);return work;
 }
 private async request(maps:RoleMap[]){
  try{
   await this.budget.beforeRequest();
   const query='query AccountRoleMaps {'+maps.map((m,i)=>`m${i}:match(id:${m.id}){id startDateTime leagueId players{steamAccountId isRadiant heroId position}}`).join(' ')+'}';
   const r=await this.fetcher('https://api.stratz.com/graphql',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json','User-Agent':'STRATZ_API'},body:JSON.stringify({query})});
   const retry=r.headers.get('retry-after');
   const retryMs=retry===null?null:/^\d+$/.test(retry)?Number(retry)*1000:Math.max(0,Date.parse(retry)-Date.now());
   await this.budget.observe(r.status,Number.isFinite(retryMs)?retryMs:null,r.headers);
   if(!r.ok)throw new RoleProfileSourceError(r.status===429?'source_rate_limited':'source_http_error');
   if(!r.body)throw new RoleProfileSourceError('source_empty');
   const reader=r.body.getReader(),chunks:Uint8Array[]=[];let total=0;
   for(;;){const part=await reader.read();if(part.done)break;total+=part.value.length;if(total>2097152){await reader.cancel();throw new RoleProfileSourceError('source_too_large');}chunks.push(part.value);}
   const text=Buffer.concat(chunks).toString('utf8');if(text.includes(this.token))throw new RoleProfileSourceError('source_invalid_payload');
   return {rows:parseRoleMaps(text,maps,new Date().toISOString()),reason:null};
  }catch(e){return {rows:[],reason:e instanceof RoleProfileSourceError?e.code:'source_unavailable'};}
 }
}
