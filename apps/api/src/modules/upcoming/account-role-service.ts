import {sql,RoleProfileRepository,type Db} from '@dota/db';
import {RoleProfileSourceError} from '@dota/ingestion';
import {z} from 'zod';
import type {AppConfig} from '../../config.js';
import type {AccountFive} from './account-five-contract.js';
import {accountRoleFrequency,type RoleMap} from './account-role-contract.js';
import {AccountRoleSource} from './account-role-source.js';
const signature=(ids:string[])=>[...ids].sort().join(',');
export function sampleRoleMaps(maps:RoleMap[],accounts:string[]){
 const wanted=signature(accounts),chosen=new Map<string,RoleMap>();
 const sorted=[...maps].sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||(BigInt(a.id)>BigInt(b.id)?-1:1));
 const exact=sorted.filter(m=>[false,true].some(dire=>signature(m.players.filter(p=>(p.slot>=128)===dire).map(p=>p.accountId))===wanted));
 // Prioritize current-five evidence, then round-robin histories so one active player cannot starve the others.
 for(const m of exact.slice(0,20))chosen.set(m.id,m);
 const queues=accounts.map(id=>sorted.filter(m=>m.players.some(p=>p.accountId===id)));
 for(let i=0;i<20&&chosen.size<20;i++)for(const queue of queues){const m=queue[i];if(m&&chosen.size<20)chosen.set(m.id,m);}
 return [...chosen.values()];
}
export async function readAccountRoleMaps(archive:Db,accounts:string[],at:string,projected=false):Promise<RoleMap[]>{
 return archive.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
  if((await sql`SELECT 1 FROM descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1`.execute(tx)).rows.length!==1)throw Error('wrong_archive');
  const from=new Date(Date.parse(at)-60*86400000).toISOString();
  const rows=(await sql<{id:string;started:Date;players:unknown}>`SELECT m.id::text,m.started_at started,
   jsonb_agg(jsonb_build_object('accountId',p.source_account_id::text,'heroId',p.hero_id,'slot',p.player_slot) ORDER BY p.player_slot) players
   FROM matches m JOIN match_players p ON p.match_id=m.id
   WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
   AND m.started_at>=${from}::timestamptz AND m.started_at<${at}::timestamptz
   AND m.started_at+make_interval(secs=>m.duration_seconds)<${at}::timestamptz
   AND EXISTS(SELECT FROM match_players wanted WHERE wanted.match_id=m.id AND wanted.source_account_id=ANY(${accounts}::bigint[]))
   GROUP BY m.id HAVING count(*)=10 AND count(DISTINCT p.source_account_id)=10 AND count(DISTINCT p.hero_id)=10
   AND array_agg(p.player_slot::int ORDER BY p.player_slot)=ARRAY[0,1,2,3,4,128,129,130,131,132]
   ORDER BY m.started_at DESC,m.id DESC LIMIT 5001`.execute(tx)).rows;
  if(rows.length>5000)throw Error('role_window_too_large');
  if(!rows.length)return [];
  // The shared descriptive archive deliberately has no application leagues table.
  // Read only source edition metadata, never fetch raw outcomes into the role report.
  const mapIds=rows.map(r=>r.id);
  const hasValve=!projected&&(await sql<{present:boolean}>`SELECT to_regclass('public.descriptive_valve_receipts') IS NOT NULL present`.execute(tx)).rows[0]!.present;
  const receipts=projected?(await sql<{id:string;league:string|null}>`SELECT id::text,league FROM public.preparation_role_editions
   WHERE id=ANY(${mapIds}::bigint[]) AND fetched_at<=${at}::timestamptz`.execute(tx)).rows:
   (await sql<{id:string;league:string|null}>`SELECT canonical_match_id::text id,source_payload->>'leagueid' league
   FROM provider_ingest_receipts WHERE canonical_match_id=ANY(${mapIds}::bigint[]) AND status='accepted' AND fetched_at<=${at}::timestamptz`.execute(tx)).rows;
  if(hasValve)receipts.push(...(await sql<{id:string;league:string|null}>`SELECT match_id::text id,(raw_body::jsonb)#>>'{tourney,league_id}' league
   FROM descriptive_valve_receipts WHERE match_id=ANY(${mapIds}::bigint[]) AND status='accepted' AND fetched_at<=${at}::timestamptz
   AND payload_sha256=encode(sha256(convert_to(raw_body,'UTF8')),'hex')`.execute(tx)).rows);
  const players=z.array(z.object({accountId:z.string().regex(/^[1-9]\d*$/),heroId:z.number().int().positive(),slot:z.number().int()})).length(10);
  return rows.flatMap(r=>{
   const leagues=new Set(receipts.filter(s=>s.id===r.id).map(s=>s.league));
   const league=[...leagues][0];
   return leagues.size===1&&league&&/^[1-9]\d*$/.test(league)?[{id:r.id,leagueId:league,startedAt:r.started.toISOString(),players:players.parse(r.players)}]:[];
  });
 });
}
export class AccountRoleService{
 private source?:AccountRoleSource;
 constructor(db:Db,config:AppConfig,fetcher?:typeof fetch){
  if(!config.ROLE_PROFILES_ENABLED||!config.STRATZ_API_TOKEN)return;
  const quota=new RoleProfileRepository(db);
  this.source=new AccountRoleSource(config.STRATZ_API_TOKEN,{
   beforeRequest:async()=>{
    for(let i=0;i<3;i++){const wait=await quota.claimStratz();if(!wait)return;if(wait>1500||i===2)throw new RoleProfileSourceError('source_rate_limited');await new Promise(r=>setTimeout(r,wait+1));}
   },observe:async(status,retry,headers)=>{
    await quota.blockStratz(Math.max(status===429?retry??60000:status>=500?retry??10000:0,
     headers.get('x-ratelimit-remaining-minute')==='0'?60000:0,headers.get('x-ratelimit-remaining-day')==='0'?86400000-Date.now()%86400000:0));
   }
  },fetcher);
 }
 async report(current:AccountFive,archive?:Db){
  const at=new Date().toISOString(),ids=current.players.map(p=>p.accountId);
  const empty=(reason:string)=>accountRoleFrequency(ids,current.revision,[],at,0,reason);
  if(!archive)return empty('archive_unavailable');
  if(!this.source)return empty('source_disabled');
  let maps:RoleMap[];
  try{maps=await readAccountRoleMaps(archive,ids,at);}catch{return empty('archive_unavailable');}
  const result=await this.source.read(sampleRoleMaps(maps,ids));
  // Current reconstruction: fetchedAt is now, never backdated to map start.
  return accountRoleFrequency(ids,current.revision,result.rows,new Date().toISOString(),maps.length,result.reason);
 }
}
