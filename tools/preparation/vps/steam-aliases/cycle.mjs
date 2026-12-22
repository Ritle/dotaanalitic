import {createHash} from 'node:crypto';
import {kickoffs,prioritize} from './priority.mjs';
import {sql} from '../../../../packages/db/dist/index.js';
import {ReviewableRostersSchema,Steam32Schema} from '../../../../packages/contracts/dist/index.js';
import {SteamAliasClient,PostgresProviderBudget} from '../../../../packages/ingestion/dist/index.js';
import {parseLeagueList,parseReviewList,recentGroups,steamNameKey,steamMatchDigest,steamScope}
 from '../../../../apps/api/dist/modules/upcoming/recent-fives.js';

export function targets(rosters,receipts,links,now){
 const linked=new Set(links.map(l=>l.account)),known=new Set(links.map(l=>l.player));
 const lists=receipts.map(r=>r.stage===null?parseLeagueList(r):parseReviewList(r,r.stage));
 const accounts=new Map();
 for(const r of rosters){
  if(createHash('sha256').update(r.body).digest('hex')!==r.digest)throw Error('invalid_snapshot');
  const {data,source}=ReviewableRostersSchema.parse(JSON.parse(r.body));
  if(source.endpoint!=='/tournaments/'+r.stage+'/rosters'||source.fetchedAt!==r.fetched_at.toISOString()||
     Date.parse(source.fetchedAt)>Date.parse(now))throw Error('invalid_stage');
  for(const team of data){
   if(!team.name||!r.teams.includes(team.providerTeamId)||team.players.length<5)continue;
   const roster=new Set(team.players.flatMap(p=>p.name&&!known.has(p.providerPlayerId)?[steamNameKey(p.name)]:[]).filter(Boolean));
   if(!roster.size)continue;
   const scope=steamScope(r.stage,team);
   const query=createHash('sha256').update(JSON.stringify([scope,[...roster].sort()])).digest('hex');
   for(const group of recentGroups(lists,team.name,now)){
    for(const {accountId:id} of group[0].side.players){
     if(linked.has(id)||!Steam32Schema.safeParse(id).success)continue;
     if(group.some(hit=>hit.side.players.some(p=>p.accountId===id&&
        [p.name,p.persona].some(n=>n&&roster.has(steamNameKey(n))))))continue;
     const scopes=accounts.get(id)??new Map();
     scopes.set(scope,{query,roster,team:r.stage+'/'+team.providerTeamId});
     accounts.set(id,scopes);
    }
   }
  }
 }
 return accounts;
}

async function plan(tx,preview){
 if(!preview){
  const [lock]=(await sql`SELECT pg_try_advisory_xact_lock(304091,532) AS held`.execute(tx)).rows;
  if(!lock.held)return {status:'busy'};
  await sql`DELETE FROM steam_aliases.checks WHERE retry_at<=now() AND
    (checked_at<=now()-interval '24 hours' OR checked_at IS NULL AND retry_at<now()-interval '24 hours')`.execute(tx);
 }
 const rosters=await sql`SELECT * FROM steam_aliases.rosters ORDER BY stage`.execute(tx);
 const receipts=await sql`SELECT * FROM steam_aliases.receipts`.execute(tx);
 const links=await sql`SELECT * FROM steam_aliases.linked`.execute(tx);
 const accounts=targets(rosters.rows,receipts.rows,links.rows,new Date().toISOString());
 if(!preview){
  const items=[...accounts].flatMap(([account_id,scopes])=>
   [...scopes].map(([scope,{query}])=>({account_id,scope,query})));
  await sql`INSERT INTO steam_aliases.inventory(items) VALUES(${JSON.stringify(items)}::jsonb)
   ON CONFLICT(singleton) DO UPDATE SET items=excluded.items,planned_at=excluded.planned_at`.execute(tx);
 }
 const state=await sql`SELECT a.id,c.failures,c.retry_at<=now() OR c.account_id IS NULL AS due
   FROM unnest(${[...accounts.keys()]}::text[]) a(id)
   LEFT JOIN steam_aliases.checks c ON c.account_id=a.id
   ORDER BY c.retry_at NULLS FIRST,a.id`.execute(tx);
 const due=state.rows.filter(r=>r.due);
 const pages=await sql`SELECT * FROM steam_aliases.schedule`.execute(tx);
 const [quota]=(await sql`SELECT day_used FROM steam_aliases.provider_quotas
  WHERE provider='steam-aliases' AND day_start=date_trunc('day',now(),'UTC')`.execute(tx)).rows;
 const {row,scheduled,priority}=prioritize(due,accounts,kickoffs(pages.rows,new Date().toISOString()),quota?.day_used??0);
 const counts={accounts:accounts.size,due:due.length,scheduled,priority};
 if(preview||!due.length)return {...counts,status:preview?'preview':'waiting'};
 const {id,failures}=row;
 // Commit a short lease before reserving quota and starting network I/O.
 const [scope]=(await sql`SELECT current_schema() AS name`.execute(tx)).rows;
 if(scope.name!=='steam_aliases')throw Error('wrong_quota_schema');
 await sql`INSERT INTO steam_aliases.checks AS c(account_id,retry_at) VALUES(${id},now()+interval '5 minutes')
  ON CONFLICT(account_id) DO UPDATE SET retry_at=excluded.retry_at`.execute(tx);
 return {...counts,id,scopes:accounts.get(id),failures:failures??0};
}

export async function cycle(db,{preview=false,request=fetch}={}){
 const item=await db.transaction().setIsolationLevel('repeatable read').execute(tx=>plan(tx,preview));
 if(item.status)return item;
 const {id,scopes,accounts,due,failures}=item;
 const budget=new PostgresProviderBudget(db,{rpm:12,daily:80,monthly:1600},undefined,'steam-aliases');
 const permit=await budget.claim();
 if(!permit.allowed){
  await sql`DELETE FROM steam_aliases.checks WHERE account_id=${id} AND failures=0 AND checked_at IS NULL`.execute(db);
  return {accounts,due,status:'limited',period:permit.period};
 }
 // Claim already committed. Keep provider-wide Retry-After on the same budget.
 const client=new SteamAliasClient({claim:async()=>permit,observe:budget.observe.bind(budget)},request);
 const [entry]=await client.lookup([id]);
 if(!entry){
  await sql`UPDATE steam_aliases.checks SET failures=least(4,failures+1),
   retry_at=now()+${5*4**failures}*interval '1 minute' WHERE account_id=${id}`.execute(db);
  return {accounts,due,status:'retry'};
 }
 // The same account can be requested for different registrations. A miss
 // only applies to the exact set of names compared for that registration.
 const checked=[],hits=[],matched=new Set();
 for(const {query,roster} of scopes.values()){
  checked.push(query);
  const found=entry.names.filter(n=>roster.has(steamNameKey(n)));
  if(found.length)hits.push(query);
  for(const name of found)matched.add(steamMatchDigest(id,name));
 }
 await sql`UPDATE steam_aliases.checks SET failures=0,checked_at=${entry.fetchedAt},
  matches=${[...matched]}::text[],checked_queries=${checked}::text[],matched_queries=${hits}::text[],
  retry_at=${entry.fetchedAt}::timestamptz+interval '24 hours' WHERE account_id=${id}`.execute(db);
 return {accounts,due:due-1,status:'checked',priority:item.priority,matched:matched.size};
}
