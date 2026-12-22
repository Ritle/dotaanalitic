import {createHash} from 'node:crypto';
import {SchedulePageCacheDataSchema,schedulePageEndpoint,scheduleFreshnessReason} from '../../../../packages/contracts/dist/index.js';

// Newer observations win even when they cancel or move a previously scheduled match.
export function kickoffs(pages,now){
 const matches=new Map(),starts=new Map();
 for(const row of pages){
  if(createHash('sha256').update(row.body).digest('hex')!==row.digest)continue;
  let page;
  try{page=SchedulePageCacheDataSchema.parse(JSON.parse(row.body));}catch{continue;}
  const {source,data}=page;
  if(source.endpoint!==schedulePageEndpoint(row.page)||source.fetchedAt!==row.fetched_at.toISOString()||
     scheduleFreshnessReason(source.fetchedAt,now.replace(/Z$/,'000Z')))continue;
  for(const match of data){
   const old=matches.get(match.providerMatchId);
   if(!old||old.at<source.fetchedAt)matches.set(match.providerMatchId,{at:source.fetchedAt,match});
   else if(old.at===source.fetchedAt&&JSON.stringify(old.match)!==JSON.stringify(match))old.match=null;
  }
 }
 for(const {match} of matches.values()){
  if(match?.status!=='not_started'||!match.scheduledAt||match.scheduledAt<=now)continue;
  for(const team of match.opponents){
   const key=match.tournament.providerTournamentId+'/'+team.providerTeamId;
   if(!starts.has(key)||starts.get(key)>match.scheduledAt)starts.set(key,match.scheduledAt);
  }
 }
 return starts;
}

// Keep the previous retry/ID order for ties. Count consumed requests, not timer ticks.
export function prioritize(due,accounts,starts,used){
 const ranked=due.map(row=>{
  const time=[...accounts.get(row.id).values()].map(s=>starts.get(s.team)).filter(Boolean).sort()[0];
  return {row,time};
 });
 const scheduled=ranked.filter(x=>x.time).sort((a,b)=>a.time.localeCompare(b.time));
 const other=ranked.find(x=>!x.time);
 const selected=other&&used%5===4?other:scheduled[0]??other;
 return {row:selected?.row,scheduled:scheduled.length,priority:selected?.time?'upcoming':other?'unscheduled':'idle'};
}
