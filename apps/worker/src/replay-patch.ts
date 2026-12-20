import {sql,type Db} from '@dota/db';
import type {PgBoss} from 'pg-boss';
import {readReplayHeader,ReplayRateLimit} from './replay-header.js';

export async function collectNextReplayPatch(db:Db,read=readReplayHeader,matchIds?:readonly string[]){
  const scope=matchIds===undefined?sql`TRUE`:sql`l.match_id=ANY(${[...matchIds]}::bigint[])`;
  // A later review of an unknown build can resolve stored headers without another download.
  await sql`INSERT INTO reviewed_map_patch(match_id,patch_label,server_version,header_sha256,reviewed_at,evidence_ref)
    SELECT l.match_id,b.patch_label,l.server_version,l.header_sha256,clock_timestamp(),
      'replay_patch_lookup/'||l.match_id||' '||b.evidence_ref FROM replay_patch_lookup l
    JOIN reviewed_server_patch b USING(server_version)
    WHERE ${scope} AND l.status='header_read' AND NOT EXISTS(SELECT 1 FROM reviewed_map_patch p WHERE p.match_id=l.match_id)
    ON CONFLICT DO NOTHING`.execute(db);
  const item=(await sql<{match_id:string;cluster:number;salt:string;attempts:number}>`
    UPDATE replay_patch_lookup r SET attempts=r.attempts+1,next_check_at=clock_timestamp()+interval '2 minutes'
    WHERE r.match_id=(SELECT l.match_id FROM replay_patch_lookup l JOIN matches m ON m.id=l.match_id
      WHERE ${scope} AND l.status IN ('pending','retry') AND l.next_check_at<=now() AND m.is_pro IS TRUE AND m.ingest_state<>'conflict'
      AND NOT EXISTS(SELECT 1 FROM reviewed_map_patch p WHERE p.match_id=l.match_id)
      AND NOT EXISTS(SELECT 1 FROM replay_patch_lookup blocked WHERE blocked.cluster=l.cluster AND blocked.provider_blocked_until>now())
      ORDER BY l.next_check_at,l.match_id LIMIT 1 FOR UPDATE OF l SKIP LOCKED)
    RETURNING r.match_id,r.cluster,r.salt,r.attempts`.execute(db)).rows[0];
  if(!item)return 'idle';
  const claim=sql`match_id=${item.match_id} AND attempts=${item.attempts} AND cluster=${item.cluster} AND salt=${item.salt}
    AND status IN ('pending','retry')`;
  const url=`http://replay${item.cluster}.valve.net/570/${item.match_id}_${item.salt}.dem.bz2`;
  let header;
  try{header=await read(url);}
  catch(error){
    const delay=error instanceof ReplayRateLimit?Math.max(60000,error.waitMs):300000*item.attempts;
    const status=item.attempts>=3?'unavailable':'retry';
    await sql`UPDATE replay_patch_lookup SET status=${status},next_check_at=clock_timestamp()+${delay}*interval '1 millisecond',
      provider_blocked_until=CASE WHEN ${error instanceof ReplayRateLimit} THEN clock_timestamp()+${delay}*interval '1 millisecond' END
      WHERE ${claim}`.execute(db);
    return status;
  }
  return db.transaction().execute(async tx=>{
    const saved=await sql`UPDATE replay_patch_lookup SET status='header_read',server_version=${header.version},
      header_sha256=${header.sha},fetched_at=clock_timestamp() WHERE ${claim} RETURNING match_id`.execute(tx);
    if(!saved.rows.length)return 'superseded';
    const result=await sql`INSERT INTO reviewed_map_patch(match_id,patch_label,server_version,header_sha256,reviewed_at,evidence_ref)
      SELECT ${item.match_id},patch_label,server_version,${header.sha},clock_timestamp(),
        ${'replay_patch_lookup/'+item.match_id+' '}||evidence_ref FROM reviewed_server_patch WHERE server_version=${header.version}
      ON CONFLICT DO NOTHING RETURNING match_id`.execute(tx);
    return result.rows.length?'confirmed':'header_read';
  });
}

export async function registerReplayPatchWorker(boss:PgBoss,db:Db){
  const queue='pro-map-replay-patch';
  await boss.createQueue(queue,{policy:'singleton',retryLimit:0});
  await boss.work(queue,async()=>({status:await collectNextReplayPatch(db)}));
  await boss.schedule(queue,'* * * * *',{},{singletonKey:queue});
}
