import {sql,type Db} from '@dota/db';
import {z} from 'zod';
import type {RecentLeagueList,TournamentReviewList} from '@dota/contracts';
import type {AccountFive} from './account-five-contract.js';
import {AccountFiveHistorySchema,type AccountFiveHistory} from './account-five-history-contract.js';
import {readRecentLists} from './recent-fives.js';

type Lists=(RecentLeagueList|TournamentReviewList)[];
const day=86400000;
const signature=(ids:readonly string[])=>[...ids].sort().join(',');

// Numeric same-side participation, independent of names and organization changes.
export function fiveParticipation(lists:Lists,accounts:string[],at:string){
 const wanted=signature(accounts),seen=new Map<string,string>(),bad=new Set<string>();
 const hits=new Map<string,{league:string;provider:'opendota'|'valve';fetchedAt:string}>();
 let partial=false;
 for(const list of lists){
  if(Date.parse(list.checkedAt)>Date.parse(at)||Date.parse(list.checkedAt)<Date.parse(at)-6*3600000){partial=true;continue;}
  for(const map of list.maps){
   if(map.status!=='ready')continue;
   if(Date.parse(map.startedAt)<Date.parse(at)-30*day||map.startedAt>=at||map.startedAt>=map.source.fetchedAt||map.source.fetchedAt>at)continue;
   const sides=[...map.sides].sort((a,b)=>a.side.localeCompare(b.side));
   const fingerprint=JSON.stringify([list.leagueId,map.startedAt,sides.map(s=>[s.side,s.externalTeamId,signature(s.players?.map(p=>p.accountId)??[])])]);
   if(seen.has(map.mapId)&&seen.get(map.mapId)!==fingerprint){bad.add(map.mapId);partial=true;}
   seen.set(map.mapId,fingerprint);
   if(!sides.some(s=>s.players?.length===5&&signature(s.players.map(p=>p.accountId))===wanted))continue;
   const prior=hits.get(map.mapId);
   if(!prior||prior.fetchedAt<map.source.fetchedAt)hits.set(map.mapId,{league:list.leagueId,provider:map.source.provider,fetchedAt:map.source.fetchedAt});
  }
 }
 for(const id of bad)hits.delete(id);
 return {ids:[...hits.keys()],partial,observedAt:[...hits.values()].map(m=>m.fetchedAt).sort().at(-1)??null,
  leagues:[...new Set([...hits.values()].map(m=>m.league))].sort(),sources:[...new Set([...hits.values()].map(m=>m.provider))]};
}

export async function readFiveParticipation(remote:Db,accounts:string[],at:string){
 const {lists,recentFivesUnavailable}=await readRecentLists(remote,'selected accounts',at,new Set(accounts));
 const result=fiveParticipation(lists,accounts,at);
 const available=lists.some(l=>Date.parse(l.checkedAt)<=Date.parse(at)&&Date.parse(l.checkedAt)>=Date.parse(at)-6*3600000);
 const classifications=new Map<string,{tier:string|null;checkedAt:string}>();
 // Optional additive read-only view. An older authority must not block roster use.
 try{
  const enabled=(await sql<{enabled:boolean}>`SELECT to_regclass('tournament_maps.league_classifications') IS NOT NULL enabled`.execute(remote)).rows[0]?.enabled;
  const rows=enabled?(await sql<{league_id:string;tier:unknown;checked:Date}>`SELECT league_id,tier,checked
   FROM tournament_maps.league_classifications WHERE league_id=ANY(${result.leagues}::text[])`.execute(remote)).rows:[];
  const entry=z.object({league_id:z.string().regex(/^[1-9]\d*$/),tier:z.string().max(64).nullable(),checked:z.date()});
  for(const value of rows){const row=entry.parse(value);
   if(rows.filter(r=>r.league_id===row.league_id).length!==1||+row.checked>Date.parse(at)||+row.checked<Date.parse(at)-day)continue;
   classifications.set(row.league_id,{tier:row.tier,checkedAt:row.checked.toISOString()});
  }
 }catch{ /* Unknown classification, never a hard-coded league override. */ }
 return {ids:available?result.ids:null,participation:{status:!available?'unavailable' as const:result.partial||recentFivesUnavailable?'partial' as const:'ready' as const,
  maps:available?result.ids.length:null,observedAt:result.observedAt,sources:result.sources,
  leagues:result.leagues.map(id=>({id,tier:classifications.get(id)?.tier??null,checkedAt:classifications.get(id)?.checkedAt??null}))}};
}

export async function readFiveArchive(db:Db|undefined,accounts:string[],knownIds:string[]|null,at:string):Promise<AccountFiveHistory['archive']>{
 const empty=(status:'not_configured'|'unavailable')=>({status,exactFiveMaps:null,knownMapsImported:null,players:accounts.map(accountId=>({accountId,maps:null}))});
 if(!db)return empty('not_configured');
 try{return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
  const control=await sql`SELECT 1 FROM descriptive_archive_control WHERE singleton AND purpose='descriptive-only' AND revision=1`.execute(tx);
  if(control.rows.length!==1)throw Error('wrong_archive');
  const from=new Date(Date.parse(at)-30*day).toISOString();
  const {rows}=await sql<{id:string;accounts:string[]}>`SELECT m.id::text,
   array_agg(p.source_account_id::text ORDER BY p.player_slot) accounts
   FROM matches m JOIN match_players p ON p.match_id=m.id
   WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
    AND m.started_at>=${from}::timestamptz AND m.started_at<${at}::timestamptz
    AND m.started_at+make_interval(secs=>m.duration_seconds)<${at}::timestamptz
    AND EXISTS(SELECT FROM match_players wanted WHERE wanted.match_id=m.id AND wanted.source_account_id=ANY(${accounts}::bigint[]))
   GROUP BY m.id HAVING count(*)=10 AND count(DISTINCT p.source_account_id)=10 AND count(DISTINCT p.hero_id)=10
    AND array_agg(p.player_slot::int ORDER BY p.player_slot)=ARRAY[0,1,2,3,4,128,129,130,131,132]
   ORDER BY m.id LIMIT 5001`.execute(tx);
  if(rows.length>5000)throw Error('history_window_too_large');
  const wanted=signature(accounts),known=new Set(knownIds??[]);
  const exact=rows.filter(r=>signature(r.accounts.slice(0,5))===wanted||signature(r.accounts.slice(5))===wanted);
  return {status:'ready',exactFiveMaps:exact.length,knownMapsImported:knownIds===null?null:exact.filter(r=>known.has(r.id)).length,
   players:accounts.map(accountId=>({accountId,maps:rows.filter(r=>r.accounts.includes(accountId)).length}))};
 });}catch{return empty('unavailable');}
}

export async function accountFiveHistory(current:AccountFive,archive:Db|undefined,read:(accounts:string[],at:string)=>Promise<Awaited<ReturnType<typeof readFiveParticipation>>>){
 const at=new Date().toISOString(),accounts=current.players.map(p=>p.accountId);
 const source=await read(accounts,at).catch(()=>null);
 return AccountFiveHistorySchema.parse({revision:current.revision,checkedAt:at,fromAt:new Date(Date.parse(at)-30*day).toISOString(),
  participation:source?.participation??{status:'unavailable',maps:null,observedAt:null,sources:[],leagues:[]},
  archive:await readFiveArchive(archive,accounts,source?.ids??null,at)});
}
