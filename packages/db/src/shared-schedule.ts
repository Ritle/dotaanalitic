import {createHash} from 'node:crypto';
import {CatalogIdSchema, RostersCacheDataSchema, ScheduleCacheDataSchema, SchedulePageCacheDataSchema,
  scheduleFreshnessReason, schedulePageEndpoint} from '@dota/contracts';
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

// Optional during a rolling upgrade. A missing view or denied access uses the
// existing provider path, which must still obtain a slot at the shared authority.
async function preparationSnapshot(db:Db,key:string,endpoint:string) {
  type Receipt={body:string;digest:string;fetched:string;checked:string};
  let row:Receipt|undefined;
  try{
    [row]=(await sql<Receipt>`SELECT body,digest,
      to_char(fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fetched,
      to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked
      FROM preparation_authority.current_snapshots
      WHERE cache_key=${key} AND fetched_at<=recorded_at AND recorded_at<=statement_timestamp()
        AND fetched_at=date_trunc('milliseconds',fetched_at)`.execute(db)).rows;
  }catch(error){
    if(error instanceof Error&&'code' in error&&['42P01','3F000','42501'].includes(String(error.code)))return null;
    throw error;
  }
  if(!row||scheduleFreshnessReason(row.fetched,row.checked))return null;
  if(createHash('sha256').update(row.body).digest('hex')!==row.digest)throw Error('invalid_preparation_digest');
  const raw:unknown=JSON.parse(row.body);
  const check=(source:{endpoint:string;fetchedAt:string})=>{
    if(source.endpoint!==endpoint||source.fetchedAt!==row.fetched)throw Error('wrong_preparation_source');
  };
  if(key.startsWith('page:')){
    const snapshot=SchedulePageCacheDataSchema.parse(raw);
    check(snapshot.source);
    if(snapshot.data.some(m=>new Set(m.opponents.map(t=>t.providerTeamId)).size!==m.opponents.length))
      throw Error('duplicate_opponent');
    return snapshot;
  }
  const roster=RostersCacheDataSchema.parse(raw);
  check(roster.source);
  // The worker retains overlapping entrants for review. The operator path is as strict as PandaRostersSchema.
  if(new Set(roster.data.map(t=>t.providerTeamId)).size!==roster.data.length)throw Error('duplicate_roster_team');
  const players=roster.data.flatMap(t=>t.players.map(p=>p.providerPlayerId));
  if(new Set(players).size!==players.length)throw Error('duplicate_roster_player');
  return roster;
}

export function readSharedExtraPage(db:Db,page:number) {
  if(page===1)throw Error('invalid_extra_page');
  return preparationSnapshot(db,'page:'+page,schedulePageEndpoint(page));
}

export function readSharedRosters(db:Db,stage:string) {
  CatalogIdSchema.parse(stage);
  return preparationSnapshot(db,'tournament:'+stage,'/tournaments/'+stage+'/rosters');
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
