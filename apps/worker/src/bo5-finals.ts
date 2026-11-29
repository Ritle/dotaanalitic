import {sql,type Db,PandaScoreQuotaRepository} from '@dota/db';
import {DurablePandaScoreBudget,PandaScoreClient,PandaScoreError,resolveBo5Final,type FinalWatch} from '@dota/ingestion';
import type {PgBoss} from 'pg-boss';

type ClaimedWatch=FinalWatch & {scheduleSha:string;claim:string};
type BracketReader=Pick<PandaScoreClient,'getTournamentBracket'>;

export async function checkNextBo5Final(db:Db,client:BracketReader){
  const watch=(await sql<ClaimedWatch>`UPDATE bo5_final_watches w SET next_check_at=clock_timestamp()+interval '2 minutes'
    WHERE match_id=(SELECT c.match_id FROM bo5_final_watches c
      WHERE c.eligible AND c.next_check_at<=clock_timestamp() AND c.scheduled_at>clock_timestamp()
        AND c.scheduled_at<=clock_timestamp()+interval '6 hours' AND c.last_status IS DISTINCT FROM 'started'
        AND NOT EXISTS(SELECT 1 FROM bo5_finalist_observations o WHERE o.match_id=c.match_id)
      ORDER BY c.next_check_at,c.scheduled_at,c.match_id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING match_id::text AS "matchId",tournament_id::text AS "tournamentId",scheduled_at AS "scheduledAt",
      announced_ids AS "announcedIds",schedule_sha AS "scheduleSha",next_check_at::text AS claim`.execute(db)).rows[0];
  if(!watch)return 'idle';
  const current=sql`match_id=${watch.matchId} AND next_check_at=${watch.claim}::timestamptz AND schedule_sha=${watch.scheduleSha}`;
  let bracket;
  try{bracket=await client.getTournamentBracket(watch.tournamentId);}
  catch(error){
    if(!(error instanceof PandaScoreError))throw error;
    const delay=Math.max(120000,error.retryAfterMs??0);
    await sql`UPDATE bo5_final_watches SET last_status=${error.code},
      next_check_at=clock_timestamp()+${delay}*interval '1 millisecond' WHERE ${current}`.execute(db);
    return error.code;
  }
  const resolution=resolveBo5Final(watch,bracket.data,bracket.source.fetchedAt);
  return db.transaction().execute(async tx=>{
    const locked=await sql`SELECT 1 FROM bo5_final_watches WHERE ${current} AND eligible FOR UPDATE`.execute(tx);
    if(!locked.rows.length)return 'superseded';
    let status:string=resolution.status;
    if(resolution.status==='ready'){
      const saved=await sql`WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS now)
        INSERT INTO bo5_finalist_observations(match_id,tournament_id,upper_match_id,lower_match_id,upper_team_id,
          lower_team_id,scheduled_at,schedule_sha,bracket_endpoint,bracket_sha,bracket_evidence,bracket_fetched_at,recorded_at)
        SELECT w.match_id,w.tournament_id,${resolution.upperMatch},${resolution.lowerMatch},${resolution.upperTeam},
          ${resolution.lowerTeam},w.scheduled_at,w.schedule_sha,${bracket.source.endpoint},${bracket.source.payloadSha256},
          ${JSON.stringify(resolution.evidence)}::jsonb,${bracket.source.fetchedAt}::timestamptz,stamp.now FROM bo5_final_watches w,stamp
        WHERE w.match_id=${watch.matchId} AND w.schedule_fetched_at<=${bracket.source.fetchedAt}::timestamptz
          AND ${bracket.source.fetchedAt}::timestamptz<=stamp.now AND stamp.now<w.scheduled_at
        ON CONFLICT (match_id) DO NOTHING RETURNING match_id`.execute(tx);
      status=saved.rows.length?'recorded':'outside_window';
    }
    await sql`UPDATE bo5_final_watches SET last_status=${status} WHERE ${current}`.execute(tx);
    return status;
  });
}

export async function registerBo5FinalistWorker(boss:PgBoss,db:Db,token:string|undefined){
  if(!token?.trim())return;
  const queue='bo5-finalist-check',budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
  await boss.createQueue(queue,{policy:'singleton',retryLimit:0});
  await boss.work(queue,async ()=>({status:await checkNextBo5Final(db,new PandaScoreClient({apiToken:token,maxRequests:1},{budget}))}));
  await boss.schedule(queue,'* * * * *',{},{singletonKey:queue});
}
