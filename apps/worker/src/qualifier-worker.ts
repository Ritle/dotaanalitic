import {createHash} from 'node:crypto';
import {sql,type Db} from '@dota/db';
import type {OpenDotaClient} from '@dota/ingestion';
import type {PgBoss} from 'pg-boss';
import {discoverQualifier,readQualifierStratz,verifyQualifierMap,QualifierError} from './qualifier-sources.js';

type Stage={id:string;league:string;from:Date;until:Date;lease:string};
function failure(error:unknown){
  const supplied=error && typeof error==='object' && 'retryAfterMs' in error ? Number(error.retryAfterMs):0;
  return {reason:error instanceof QualifierError?error.reason:'source_error',delay:Number.isFinite(supplied)?Math.max(0,supplied):0};
}
export async function collectQualifiers(db:Db,od:()=>Pick<OpenDotaClient,'getMatch'>,token:string|undefined,
  sources={discover:discoverQualifier,stratz:readQualifierStratz}){
  const {rows:[stage]}=await sql<Stage>`UPDATE closed_qualifier_stages SET next_scan=clock_timestamp()+interval '2 minutes'
    WHERE id=(SELECT id FROM closed_qualifier_stages WHERE enabled AND selection_id IS NULL AND starts_at<=now() AND next_scan<=now()
      AND (last_scan IS NULL OR last_scan<ends_at+interval '2 days') ORDER BY next_scan LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id,league_id AS league,starts_at AS "from",ends_at AS until,next_scan::text AS lease`.execute(db);
  if(stage){
    try{
      if(!token)throw new QualifierError('token_missing');
      const discovery=await sources.discover(stage.league,stage.from,stage.until);
      await db.transaction().execute(async tx=>{
        const lock=await sql`SELECT 1 FROM closed_qualifier_stages WHERE id=${stage.id} AND enabled AND next_scan=${stage.lease} FOR UPDATE`.execute(tx);
        if(!lock.rows.length)return;
        await sql`INSERT INTO closed_qualifier_candidates(stage_id,match_id,discovery_sha,discovered_at)
          SELECT ${stage.id}::uuid,id,${discovery.sha},now() FROM unnest(${discovery.ids}::bigint[]) AS id ON CONFLICT DO NOTHING`.execute(tx);
        await sql`UPDATE closed_qualifier_stages SET last_scan=now(),scan_status=${discovery.ids.length?'scanned':'empty'},
          next_scan=now()+interval '15 minutes' WHERE id=${stage.id}`.execute(tx);
      });
    }catch(error){
      const f=failure(error);
      await sql`UPDATE closed_qualifier_stages SET scan_status=${f.reason},next_scan=now()+${Math.max(900000,f.delay)}*interval '1 millisecond'
        WHERE id=${stage.id} AND next_scan=${stage.lease}`.execute(db);
    }
  }
  const {rows:[row]}=await sql<Stage & {matchId:string;discovery:string;discoveredAt:Date;selection:string|null;
    revision:string|null;series:string|null;radiant:string|null;dire:string|null}>`WITH due AS (
    SELECT c.stage_id,c.match_id,s.selection_id,r.source_sha,m.series_id,m.radiant_team_id,m.dire_team_id
    FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
    LEFT JOIN closed_qualifier_selections r ON r.tournament_id=s.selection_id
    LEFT JOIN closed_qualifier_selection_maps m ON m.tournament_id=s.selection_id AND m.match_id=c.match_id
    WHERE s.enabled AND c.evidence IS NULL AND c.status NOT IN ('outside_window','dismissed') AND c.next_check<=now()
      AND (s.selection_id IS NULL OR m.match_id IS NOT NULL)
    ORDER BY c.next_check,c.match_id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
    UPDATE closed_qualifier_candidates c SET next_check=clock_timestamp()+interval '2 minutes'
    FROM due,closed_qualifier_stages s WHERE c.stage_id=due.stage_id AND c.match_id=due.match_id AND s.id=c.stage_id
    RETURNING s.id,s.league_id AS league,s.starts_at AS "from",s.ends_at AS until,c.next_check::text AS lease,
      c.match_id AS "matchId",c.discovery_sha AS discovery,c.discovered_at AS "discoveredAt",due.selection_id AS selection,
      due.source_sha AS revision,due.series_id AS series,due.radiant_team_id AS radiant,due.dire_team_id AS dire`.execute(db);
  if(!row)return 'idle';
  const current=sql`stage_id=${row.id} AND match_id=${row.matchId} AND next_check=${row.lease}
    AND EXISTS(SELECT 1 FROM closed_qualifier_stages WHERE id=${row.id} AND enabled)`;
  let evidence;
  try{
    if(!token)throw new QualifierError('token_missing');
    const stratz=await sources.stratz(db,token,row.matchId);
    const open=await od().getMatch(row.matchId);
    const map=verifyQualifierMap(open.data,stratz.map,row.league,row.matchId,row.from,row.until,open.source.fetchedAt);
    if(row.selection && (row.radiant!==map.radiant.teamId || row.dire!==map.dire.teamId ||
      (open.data.series_id!=null && open.data.series_id!==row.series)))throw new QualifierError('source_conflict');
    const receipts={valve:{leagueId:row.league,sha:row.discovery,receivedAt:row.discoveredAt.toISOString()},
      ...(row.selection?{membership:{tournamentId:row.selection,seriesId:row.series,sourceSha:row.revision}}:{}),
      stratz:{matchId:row.matchId,sha:stratz.sha,fetchedAt:stratz.fetchedAt},
      opendota:{endpoint:open.source.endpoint,sha:open.source.payloadSha256,fetchedAt:open.source.fetchedAt}};
    evidence={sources:receipts,revision:createHash('sha256').update(JSON.stringify(receipts)).digest('hex'),map};
  }catch(error){
    const f=failure(error),delay=Math.max(f.reason==='source_conflict'?86400000:900000,f.delay);
    await sql`UPDATE closed_qualifier_candidates SET status=${f.reason},next_check=now()+${delay}*interval '1 millisecond' WHERE ${current}`.execute(db);
    return f.reason;
  }
  const saved=await sql`UPDATE closed_qualifier_candidates SET status='verified',verified_at=now(),evidence=${JSON.stringify(evidence)}::jsonb
    WHERE ${current} RETURNING 1`.execute(db);
  return saved.rows.length?'verified':'superseded';
}
export async function registerQualifierWorker(boss:PgBoss,db:Db,od:()=>OpenDotaClient,token:string|undefined){
  const queue='closed-qualifier-collection';
  await boss.createQueue(queue,{policy:'singleton',retryLimit:0});
  await boss.work(queue,async()=>({status:await collectQualifiers(db,od,token?.trim().replace(/^Bearer\s+/i,''))}));
  await boss.schedule(queue,'* * * * *',{},{singletonKey:queue});
}
