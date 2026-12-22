import {z} from 'zod';
import {Steam32Schema} from '@dota/contracts';
import type {Db} from '@dota/db';
import {PostgresProviderBudget} from '../quota.js';
import {retryAfterMilliseconds} from '../opendota/client.js';
import {steamProfileOriginal} from './steam-profile-evidence.js';

type Budget=Pick<PostgresProviderBudget,'claim'|'observe'>;
export type SteamNames={accountId:string;names:string[];fetchedAt:string};
const aliases=z.array(z.object({newname:z.string().trim().min(1).max(256),
 timechanged:z.string().max(256)})).max(10);
const maxBytes=16384;
async function readNames(response:Response){
 const reader=response.body?.getReader();
 if(!reader)throw Error('steam_alias_empty');
 const chunks:Uint8Array[]=[];
 let size=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.length;
   if(size>maxBytes)throw Error('steam_alias_oversize');
   chunks.push(value);
  }
 }finally{await reader.cancel().catch(()=>{});}
 const raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
 // The displayed change date is localized. Only the fetch time is reliable.
 return [...new Set(aliases.parse(raw).map(row=>row.newname))];
}

/** Short-lived public spellings only. Never persist profile history as identity evidence. */
export class SteamAliasClient{
 private readonly cache=new Map<string,SteamNames>();
 private readonly retryAt=new Map<string,number>();
 private readonly pending=new Map<string,Promise<SteamNames|null>>();
 constructor(private readonly budget:Budget,private readonly request:typeof fetch=fetch){}
 static forDatabase(db:Db){
  return new SteamAliasClient(new PostgresProviderBudget(db,{rpm:12,daily:80,monthly:1600},undefined,'steam-aliases'));
 }
 async lookup(accounts:string[]):Promise<SteamNames[]>{
  const ids=[...new Set(z.array(Steam32Schema).max(15).parse(accounts))];
  for(const [id,value] of this.cache)if(Date.parse(value.fetchedAt)<=Date.now()-3600000)this.cache.delete(id);
  for(const [id,until] of this.retryAt)if(until<=Date.now())this.retryAt.delete(id);
  const target=ids.find(id=>!this.cache.has(id)&&!this.retryAt.has(id));
  if(target){
   const task=this.pending.get(target)??this.load(target).finally(()=>this.pending.delete(target));
   this.pending.set(target,task);
   await task.catch(()=>null);
  }
  return ids.flatMap(id=>this.cache.get(id)??[]);
 }
 private async load(accountId:string){
  if(!(await this.budget.claim()).allowed)return null;
  // An inaccessible first profile must not prevent later IDs being checked.
  this.retryAt.set(accountId,Date.now()+300000);
  const entry=await this.read(accountId);
  if(entry){
   this.retryAt.delete(accountId);
   this.cache.set(accountId,entry);
  }
  return entry;
 }
 private async read(accountId:string){
  const url=steamProfileOriginal(accountId)+'ajaxaliases/';
  const response=await this.request(url,{redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(3500),
   headers:{Accept:'application/json','User-Agent':'Dota2PersonalRoster/1.0'}});
  if(response.status!==200||response.url!==url||response.redirected||
    !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')){
   await response.body?.cancel().catch(()=>{});
   const retry=retryAfterMilliseconds(response.headers.get('retry-after'),Date.now());
   await this.budget.observe(response.status,retry??60000,{day:null,minute:null,month:null});
   return null;
  }
  const names=await readNames(response);
  return {accountId,names,fetchedAt:new Date().toISOString()};
 }
}
