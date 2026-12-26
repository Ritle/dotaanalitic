import {z} from 'zod';
import {CatalogIdSchema,Steam32Schema} from '@dota/contracts';
export const AccountRoleReportSchema=z.object({
 revision:z.number().int().positive(),policy:z.literal('account-role-frequency-v1'),
 checkedAt:z.iso.datetime(),fromAt:z.iso.datetime(),windowDays:z.literal(60),maxMaps:z.literal(20),
 source:z.literal('stratz_map_position'),basis:z.literal('provider_estimate'),
 status:z.enum(['ready','partial','unavailable']),reason:z.string().nullable(),
 availableMaps:z.number().int().nonnegative(),sampledMaps:z.number().int().nonnegative(),
 players:z.array(z.object({accountId:Steam32Schema,rolePos:z.number().int().min(1).max(5).nullable(),
  scope:z.enum(['exact_five','player_history']),n:z.number().int().nonnegative(),topCount:z.number().int().nonnegative(),
  distribution:z.array(z.number().int().nonnegative()).length(5),
  evidence:z.array(z.object({mapId:CatalogIdSchema,startedAt:z.iso.datetime(),rolePos:z.number().int().min(1).max(5),
   fetchedAt:z.iso.datetime(),sha256:z.string().regex(/^[a-f0-9]{64}$/)})),
  reasons:z.array(z.enum(['no_data','small_sample','tie','duplicate_role']))})).length(5)
}).strict();
export type AccountRoleReport=z.infer<typeof AccountRoleReportSchema>;
export type RoleMap={id:string;leagueId:string;startedAt:string;players:{accountId:string;heroId:number;slot:number}[]};
export type RoleObservation={map:RoleMap;roles:{accountId:string;rolePos:number|null}[];fetchedAt:string;sha256:string};

/** Unique mode, not a confidence score. Each canonical map contributes at most once. */
export function accountRoleFrequency(accounts:string[],revision:number,maps:RoleObservation[],at:string,availableMaps:number,reason:string|null=null):AccountRoleReport{
 if(accounts.length!==5||new Set(accounts).size!==5)throw Error('invalid_five');
 const fromAt=new Date(Date.parse(at)-60*86400000).toISOString();
 const byId=new Map<string,RoleObservation>(),bad=new Set<string>();
 for(const row of maps){
  if(row.map.startedAt<fromAt||row.map.startedAt>=at||row.fetchedAt>at)continue;
  const prev=byId.get(row.map.id);
  if(prev&&JSON.stringify([prev.map,prev.roles])!==JSON.stringify([row.map,row.roles]))bad.add(row.map.id);
  else byId.set(row.map.id,row);
 }
 const valid=[...byId.values()].filter(r=>!bad.has(r.map.id)).sort((a,b)=>b.map.startedAt.localeCompare(a.map.startedAt));
 const exact=(m:RoleMap)=>[false,true].some(dire=>{
  const side=m.players.filter(p=>(p.slot>=128)===dire);
  return side.length===5&&accounts.every(id=>side.some(p=>p.accountId===id));
 });
 const players=accounts.map(accountId=>{
  const eligible=valid.filter(r=>r.roles.some(p=>p.accountId===accountId&&p.rolePos!==null));
  const same=eligible.filter(r=>exact(r.map)),scope=same.length>=3?'exact_five' as const:'player_history' as const;
  const selected=(scope==='exact_five'?same:eligible).slice(0,20);
  const evidence=selected.map(r=>({mapId:r.map.id,startedAt:r.map.startedAt,rolePos:r.roles.find(p=>p.accountId===accountId)!.rolePos!,fetchedAt:r.fetchedAt,sha256:r.sha256}));
  const distribution=[1,2,3,4,5].map(role=>evidence.filter(e=>e.rolePos===role).length);
  const topCount=Math.max(...distribution),tops=distribution.flatMap((n,i)=>n===topCount?[i+1]:[]);
  const rolePos=topCount>0&&tops.length===1?tops[0]!:null;
  const reasons:AccountRoleReport['players'][number]['reasons']=[];
  if(!evidence.length)reasons.push('no_data');
  if(evidence.length<3)reasons.push('small_sample');
  if(evidence.length&&rolePos===null)reasons.push('tie');
  return {accountId,rolePos,scope,n:evidence.length,topCount,distribution,evidence,reasons};
 });
 for(const p of players)if(p.rolePos!==null&&players.filter(q=>q.rolePos===p.rolePos).length>1)p.reasons.push('duplicate_role');
 const ready=players.every(p=>p.rolePos!==null&&p.reasons.length===0);
 return AccountRoleReportSchema.parse({revision,policy:'account-role-frequency-v1',checkedAt:at,fromAt,windowDays:60,maxMaps:20,
  source:'stratz_map_position',basis:'provider_estimate',status:ready?'ready':players.some(p=>p.n)?'partial':'unavailable',reason,
  availableMaps,sampledMaps:valid.length,players});
}
