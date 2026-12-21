import {createHash,randomUUID} from 'node:crypto';
import {sql} from '../../../packages/db/dist/index.js';
import {SchedulePageCacheDataSchema,scheduleFreshnessReason,schedulePageEndpoint} from '../../../packages/contracts/dist/index.js';

const sha=text=>createHash('sha256').update(text).digest('hex');
export const pageLimit=5;

export async function firstPage(tx){
  const [page]=(await sql`SELECT id,snapshot_text,snapshot_sha256,fetched_at,recorded_at,statement_timestamp() AS checked,
    to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS precise
    FROM schedule_feed.pages ORDER BY fetched_at DESC,id DESC LIMIT 1`.execute(tx)).rows;
  if(!page||sha(page.snapshot_text)!==page.snapshot_sha256)throw Error('schedule_invalid');
  const {data,source}=SchedulePageCacheDataSchema.parse(JSON.parse(page.snapshot_text));
  if(source.endpoint!==schedulePageEndpoint(1)||source.fetchedAt!==page.fetched_at.toISOString()||
     page.fetched_at>page.recorded_at||page.recorded_at>page.checked||scheduleFreshnessReason(source.fetchedAt,page.precise))return null;
  return {id:page.id,checked:page.checked,data};
}

export async function rememberStages(tx,page,extraId=null){
  const stages=new Map();
  for(const match of page.data){
    if(match.status!=='not_started'||!match.scheduledAt||Date.parse(match.scheduledAt)<=page.checked.getTime())continue;
    const id=match.tournament.providerTournamentId;
    if(!stages.has(id)||stages.get(id)<match.scheduledAt)stages.set(id,match.scheduledAt);
  }
  // An absent stage cannot extend its Swiss grace period. A shorter page must
  // not shorten an existing watch for a later game from another page.
  for(const [stage,start] of [...stages].sort(([a],[b])=>a.localeCompare(b))){
    await sql`INSERT INTO preparation_authority.worker_stages AS s(stage,schedule_id,watch_until,extra_id)
      VALUES(${stage},${page.id},least(${start}::timestamptz,now()+interval '24 hours')+interval '24 hours',${extraId})
      ON CONFLICT(stage) DO UPDATE SET schedule_id=excluded.schedule_id,watch_until=excluded.watch_until,extra_id=excluded.extra_id
      WHERE s.watch_until<=excluded.watch_until`.execute(tx);
  }
  return stages.size;
}

async function claim(tx){
  const [cursor]=(await sql`SELECT page FROM preparation_authority.discovery
    WHERE singleton AND next_at<=now() FOR UPDATE SKIP LOCKED`.execute(tx)).rows;
  if(!cursor)return null;
  const first=await firstPage(tx);
  if(!first)return null;
  if(first.data.length<20){
    await sql`UPDATE preparation_authority.discovery SET page=2,next_at=now()+interval '5 minutes',
      last_page=1,last_size=${first.data.length},last_at=now(),lease=NULL,failure=NULL,capped=false WHERE singleton`.execute(tx);
    return null;
  }
  const lease=randomUUID();
  await sql`UPDATE preparation_authority.discovery SET next_at=now()+interval '90 seconds',
    lease=${lease},failure='interrupted' WHERE singleton`.execute(tx);
  return {page:cursor.page,anchor:first.id,lease};
}

// Discover at most one extra page per tick. The first page always belongs to
// schedule_feed. A page failure cannot roll back a completed roster check.
export async function discover(db,load){
  const task=await db.transaction().execute(claim);
  if(!task)return {status:'idle'};
  const {page,anchor,lease}=task;
  try{
    const snapshot=SchedulePageCacheDataSchema.parse(await load(page));
    if(snapshot.source.endpoint!==schedulePageEndpoint(page))throw Error('invalid_page');
    return await db.transaction().execute(async tx=>{
      await sql`SET LOCAL lock_timeout='4s'`.execute(tx);
      const [active]=(await sql`SELECT clock_timestamp() AS checked FROM preparation_authority.discovery
        WHERE singleton AND lease=${lease} AND next_at>clock_timestamp() FOR UPDATE`.execute(tx)).rows;
      if(!active)return {status:'lease_expired',page};
      const {data,source}=snapshot,body=JSON.stringify(snapshot);
      const [receipt]=(await sql`INSERT INTO preparation_authority.extra_pages(schedule_id,page,fetched_at,body,digest)
        VALUES(${anchor},${page},${source.fetchedAt},${body},${sha(body)}) RETURNING id`.execute(tx)).rows;
      const stages=await rememberStages(tx,{id:anchor,checked:active.checked,data},receipt.id);
      const capped=page===pageLimit&&data.length===20;
      const end=capped||data.length<20;
      await sql`UPDATE preparation_authority.discovery SET page=${end?2:page+1},
        next_at=clock_timestamp()+make_interval(mins=>${end?15:1}),lease=NULL,failure=NULL,
        last_page=${page},last_size=${data.length},last_at=clock_timestamp(),capped=${capped}
        WHERE singleton`.execute(tx);
      return {status:'published',page,matches:data.length,stages,capped};
    });
  }catch(e){
    const reason=/^source_[a-z_]+$/.test(e.code??'')?e.code:'invalid_page';
    const wait=Math.max(900000,Number.isFinite(e.retryAfterMs)?e.retryAfterMs:0);
    // Restart at page two so one permanently malformed later page cannot starve earlier ones.
    await sql`UPDATE preparation_authority.discovery SET page=2,next_at=clock_timestamp()+${wait}*interval '1 millisecond',
      failure=${reason},lease=NULL WHERE singleton AND lease=${lease}`.execute(db);
    return {status:'failed',page,reason};
  }
}
