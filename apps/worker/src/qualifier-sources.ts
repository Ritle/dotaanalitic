import {createHash} from 'node:crypto';
import {z} from 'zod';
import {ProviderIdSchema,leagueRosterOriginal,retryAfterMilliseconds,type OpenDotaMatch} from '@dota/ingestion';
import {RoleProfileRepository,type Db} from '@dota/db';

const id=ProviderIdSchema, seconds=z.number().int().positive().max(253402300799);
const bracket=z.object({info:z.object({league_id:id}),series_infos:z.array(z.object({
  start_time:z.number().int().nonnegative(),match_ids:z.array(id).nullish(),
})).max(10000)});
const account=z.number().int().min(0).max(4294967295).nullish();
const nativeMap=z.object({id,leagueId:id,startDateTime:seconds,endDateTime:seconds,durationSeconds:seconds,
  radiantTeamId:id,direTeamId:id,didRadiantWin:z.boolean(),players:z.array(z.object({
    steamAccountId:account,playerSlot:z.number().int(),isRadiant:z.boolean(),
  })).max(10).nullish()});
const sha=(body:string)=>createHash('sha256').update(body).digest('hex');
export class QualifierError extends Error{
  constructor(readonly reason:string,readonly retryAfterMs=0){super(reason);}
}
async function boundedBody(response:Response){
  const reader=response.body?.getReader();
  if(!reader)throw new QualifierError('source_error');
  const chunks:Uint8Array[]=[];let size=0;
  try{
    for(;;){
      const part=await reader.read();if(part.done)break;
      size+=part.value.byteLength;if(size>4*1024*1024)throw new QualifierError('source_error');
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}
export async function discoverQualifier(league:string,from:Date,until:Date){
  const response=await fetch(leagueRosterOriginal(league),{signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!response.ok){await response.body?.cancel();throw new QualifierError('source_error',retryAfterMilliseconds(response.headers.get('retry-after'),Date.now())??0);}
  const raw=await boundedBody(response),data=bracket.parse(JSON.parse(raw));
  if(data.info.league_id!==league)throw new QualifierError('league_conflict');
  const ids=data.series_infos.filter(s=>s.start_time*1000>=from.getTime()&&s.start_time*1000<until.getTime())
    .flatMap(s=>s.match_ids??[]);
  return {ids:[...new Set(ids)],sha:sha(raw)};
}
export async function readQualifierStratz(db:Db,token:string,matchId:string){
  const quota=new RoleProfileRepository(db),wait=await quota.claimStratz();
  if(wait)throw new QualifierError('rate_limited',wait);
  const query=`{match(id:${id.parse(matchId)}){id leagueId startDateTime endDateTime durationSeconds radiantTeamId direTeamId didRadiantWin players{steamAccountId playerSlot isRadiant}}}`;
  const r=await fetch('https://api.stratz.com/graphql',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','User-Agent':'STRATZ_API'},body:JSON.stringify({query})});
  const retry=retryAfterMilliseconds(r.headers.get('retry-after'),Date.now())??0;
  await quota.blockStratz(Math.max(r.status===429?Math.max(60000,retry):retry,
    r.headers.get('x-ratelimit-remaining-minute')==='0'?60000:0,r.headers.get('x-ratelimit-remaining-day')==='0'?86400000-Date.now()%86400000:0));
  if(!r.ok){await r.body?.cancel();throw new QualifierError(r.status===429?'rate_limited':'source_error',retry);}
  const raw=await boundedBody(r),data=z.object({data:z.object({match:z.unknown()}),errors:z.array(z.unknown()).optional()}).parse(JSON.parse(raw));
  if(data.errors?.length||!data.data.match)throw new QualifierError('missing_source');
  return {map:data.data.match,sha:sha(raw),fetchedAt:new Date().toISOString()};
}
export function verifyQualifierMap(od:OpenDotaMatch,other:unknown,league:string,matchId:string,from:Date,until:Date,fetchedAt:string){
  const parsed=nativeMap.safeParse(other);
  if(!parsed.success)throw new QualifierError('missing_source');
  const m=parsed.data;
  if(m.id!==matchId||od.match_id!==matchId||m.leagueId!==league||od.leagueid!==league||
    m.radiantTeamId!==od.radiant_team_id||m.direTeamId!==od.dire_team_id||m.radiantTeamId===m.direTeamId||
    m.startDateTime!==od.start_time||m.durationSeconds!==od.duration||m.endDateTime!==m.startDateTime+m.durationSeconds||
    m.didRadiantWin!==od.radiant_win)throw new QualifierError('source_conflict');
  const start=new Date(m.startDateTime*1000),end=new Date(m.endDateTime*1000);
  if(start<from||start>=until)throw new QualifierError('outside_window');
  if(end.getTime()>=Date.parse(fetchedAt))throw new QualifierError('not_completed');
  const native=m.players??[],open=od.players??[];
  function validSlots(slots:(number|null|undefined)[],ids:string[]){
    return slots.every(v=>v!=null&&(v>=0&&v<=4||v>=128&&v<=132)) &&
      new Set(slots).size===slots.length && new Set(ids).size===ids.length;
  }
  if(!validSlots(open.map(p=>p.player_slot),open.flatMap(p=>p.account_id??[]))||
    !validSlots(native.map(p=>p.playerSlot),native.flatMap(p=>p.steamAccountId?[String(p.steamAccountId)]:[]))||
    native.some(p=>p.isRadiant!==(p.playerSlot<128)))throw new QualifierError('source_conflict');
  function side(base:number,teamId:string){
    const accounts:string[]=[];
    for(let i=base;i<base+5;i++){
      const a=open.find(p=>p.player_slot===i),b=native.find(p=>p.playerSlot===i);
      if(!a?.account_id||!b?.steamAccountId)continue;
      if(a.account_id!==String(b.steamAccountId))throw new QualifierError('source_conflict');
      accounts.push(a.account_id);
    }
    return {teamId,accounts:accounts.length===5?accounts:null};
  }
  const radiant=side(0,m.radiantTeamId),dire=side(128,m.direTeamId);
  return {matchId,startedAt:start.toISOString(),endedAt:end.toISOString(),fetchedAt,radiantWon:m.didRadiantWin,radiant,dire};
}
