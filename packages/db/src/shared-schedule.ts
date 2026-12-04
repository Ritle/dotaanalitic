import {createHash} from 'node:crypto';
import {ScheduleCacheDataSchema, scheduleFreshnessReason, schedulePageEndpoint} from '@dota/contracts';
import {createDatabase, isApplicationConnection, sql, type Db} from './index.js';

export function configuredScheduleAuthority(db:Db) {
  if(!isApplicationConnection(db)||process.env.VITEST||process.env.NODE_ENV==='test')return undefined;
  return process.env.PANDASCORE_SHARED_DATABASE_URL;
}

export async function withScheduleAuthority<T>(url:string, action:(db:Db)=>Promise<T>) {
  const db=createDatabase(url);
  try { return await action(db); } finally { await db.destroy(); }
}

function parsePage(value:unknown) {
  const page=ScheduleCacheDataSchema.parse(value);
  if(page.source.endpoint!==schedulePageEndpoint(1))throw Error('wrong_schedule_endpoint');
  return page;
}

export async function readSharedSchedulePage(db:Db) {
  const {rows:[row]}=await sql<{body:string;digest:string;now:string}>`SELECT snapshot_text AS body,
    snapshot_sha256 AS digest,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now
    FROM schedule_feed.pages ORDER BY fetched_at DESC LIMIT 1`.execute(db);
  if(!row || createHash('sha256').update(row.body).digest('hex')!==row.digest)throw Error('schedule_receipt_unavailable');
  const page=parsePage(JSON.parse(row.body));
  if(scheduleFreshnessReason(page.source.fetchedAt,row.now))throw Error('schedule_receipt_expired');
  return page;
}

// The transaction owns the polling slot through the bounded HTTP request. The quota
// uses a separate connection so a failed publication cannot refund a provider call.
export async function collectSharedSchedulePage(db:Db,fetchPage:()=>Promise<unknown>,token:string) {
  if(!token.trim())throw Error('missing_api_token');
  return db.transaction().execute(async tx=>{
    const lock=await sql<{held:boolean}>`SELECT pg_try_advisory_xact_lock(304091,1) AS held`.execute(tx);
    if(!lock.rows[0]!.held)return {status:'busy'} as const;
    const due=await sql`UPDATE schedule_feed.poll SET next_attempt_at=clock_timestamp()+interval '2 minutes'
      WHERE singleton AND next_attempt_at<=clock_timestamp() RETURNING singleton`.execute(tx);
    if(!due.rows.length)return {status:'cooldown'} as const;
    let page;
    try {
      page=parsePage(await fetchPage());
      if(JSON.stringify(page).includes(token.trim()))throw Error('credential_echo');
    } catch {
      return {status:'source_unavailable'} as const;
    }
    const body=JSON.stringify(page);
    const digest=createHash('sha256').update(body).digest('hex');
    const inserted=await sql<{id:string}>`INSERT INTO schedule_feed.pages(fetched_at,snapshot_text,snapshot_sha256)
      SELECT ${page.source.fetchedAt}::timestamptz,${body},${digest}
      WHERE ${page.source.fetchedAt}::timestamptz<=clock_timestamp()
        AND ${page.source.fetchedAt}::timestamptz>clock_timestamp()-interval '5 minutes'
      ON CONFLICT(fetched_at) DO NOTHING RETURNING id::text`.execute(tx);
    return inserted.rows.length?{status:'published',pageId:inserted.rows[0]!.id,matches:page.data.length} as const:
      {status:'receipt_rejected'} as const;
  });
}
