import {z} from 'zod';
import {ProviderIdSchema as Id} from './schemas.js';

const row=z.object({
  match_id:Id,leagueid:Id,series_id:Id,start_time:z.number().int().positive(),
  tier:z.enum(['professional','premium']),account_id:Id.refine(x=>BigInt(x)<=4294967295n),
  player_slot:z.number().int().refine(n=>n>=0&&n<=4||n>=128&&n<=132),
  lane:z.number().int().min(0).max(4).nullable(),
  farm_order:z.union([z.literal(1),z.literal(2)]).nullable(),
  series_maps:z.number().int().positive(),recent:z.boolean()
}).strict();

export const RoleProjectionSchema=z.object({
  err:z.null(),rowCount:z.number().int(),rows:z.array(row).max(100)
}).refine(value=>value.rowCount===value.rows.length);

export function roleProjectionEndpoint(teamId:string,mapIds:readonly string[],cutoffAt:string){
  const team=Id.parse(teamId);
  const ids=z.array(Id).min(3).max(20).refine(a=>a.length===new Set(a).size).parse(mapIds);
  const end=Math.floor(Date.parse(z.iso.datetime().parse(cutoffAt))/1000);
  // Sibling count is unfiltered. Rank against all recent professional appearances,
  // including maps from other organizations and those outside the reviewed series.
  const query=`WITH eligible AS (
    SELECT m.match_id,m.leagueid,m.series_id,m.start_time,l.tier,
      CASE WHEN m.radiant_team_id=${team} THEN 0 ELSE 128 END base,
      (SELECT count(*)::int FROM matches s WHERE s.series_id=m.series_id) series_maps
    FROM matches m JOIN leagues l USING(leagueid)
    WHERE m.match_id IN (${ids.sort().join(',')}) AND m.series_id>0 AND m.lobby_type=1
      AND ${team} IN (m.radiant_team_id,m.dire_team_id) AND m.radiant_team_id<>m.dire_team_id
      AND l.tier IN ('professional','premium') AND m.start_time>=${end-2592000}
      AND m.duration>0 AND m.start_time+m.duration<${end}
      AND EXISTS(SELECT 1 FROM player_matches c WHERE c.match_id=m.match_id GROUP BY c.match_id
        HAVING count(*)=10 AND count(DISTINCT c.account_id)=10 AND min(c.account_id)>0
        AND max(c.account_id)<4294967295 AND count(DISTINCT c.player_slot)=10
        AND bool_and(c.player_slot BETWEEN 0 AND 4 OR c.player_slot BETWEEN 128 AND 132))
  ), lanes AS (
    SELECT e.*,p.account_id,p.player_slot,p.lane_role lane,p.gold_per_min rate,
      count(p.gold_per_min) OVER w n,min(p.gold_per_min) OVER w lo,max(p.gold_per_min) OVER w hi
    FROM eligible e JOIN player_matches p USING(match_id)
    WHERE p.player_slot BETWEEN e.base AND e.base+4
    WINDOW w AS (PARTITION BY e.match_id,p.lane_role)
  )
  SELECT a.match_id::text,a.leagueid::text,a.series_id::text,a.start_time,a.tier,
    a.account_id::text,a.player_slot,a.lane,a.series_maps,
    CASE WHEN a.lane IN (1,3) AND a.n=2 AND a.lo>0 AND a.hi>a.lo
      THEN CASE WHEN a.rate=a.hi THEN 1 ELSE 2 END END AS farm_order,
    NOT EXISTS(SELECT 1 FROM player_matches p JOIN matches m USING(match_id) JOIN leagues l USING(leagueid)
      WHERE p.account_id=a.account_id AND (m.start_time,m.match_id)>(a.start_time,a.match_id)
        AND l.tier IN ('professional','premium') AND m.duration>0 AND m.start_time+m.duration<${end}
      OFFSET 19 LIMIT 1) AS recent
  FROM lanes a ORDER BY a.match_id,a.player_slot`;
  return '/explorer?'+new URLSearchParams({sql:query});
}
