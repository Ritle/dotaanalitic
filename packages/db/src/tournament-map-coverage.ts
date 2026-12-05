import {sql,type Db} from './index.js';

export async function tournamentMapCoverage(db:Db,tournament:string,teams:string[],checkedAt:string){
  if(!teams.length)return [];
  const {rows}=await sql<{teamId:string;observedAt:Date;expected:number;loaded:number;verified:number}>`
    WITH snapshot AS (
      SELECT source_sha256,observed_at FROM tournament_map_inventory
      WHERE tournament_id=${tournament} AND observed_at<=${checkedAt}
      ORDER BY observed_at DESC,source_sha256 DESC LIMIT 1
    )
    SELECT i.team_id AS "teamId",s.observed_at AS "observedAt",count(*)::int AS expected,
      count(m.id)::int AS loaded,count(coalesce(m.id,r.match_id))::int AS verified
    FROM snapshot s JOIN tournament_map_inventory i USING(source_sha256)
    LEFT JOIN matches m ON m.id=i.match_id AND m.is_pro IS TRUE AND m.ingest_state<>'conflict'
      AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 AND m.synced_at<=${checkedAt}
      AND (SELECT count(DISTINCT p.source_account_id) FROM match_players p WHERE p.match_id=m.id)=10
    LEFT JOIN tournament_map_protocol_receipts r ON r.match_id=i.match_id AND r.verified_at<=${checkedAt}
    WHERE i.tournament_id=${tournament} AND i.team_id=ANY(${teams}::bigint[])
    GROUP BY i.team_id,s.observed_at ORDER BY i.team_id`.execute(db);
  return rows.map(row=>({...row,observedAt:row.observedAt.toISOString()}));
}
