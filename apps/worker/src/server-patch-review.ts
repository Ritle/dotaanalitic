import {sql,type Db} from '@dota/db';
import type {PgBoss} from 'pg-boss';
import {ArchiveLimit,inspectServerPatch} from './server-patch-archive.js';

export async function reviewNextServerPatch(db:Db,inspect=inspectServerPatch){
  const task=(await sql<{server_version:number;started_at:Date;attempts:number}>`
    WITH candidate AS (
      SELECT l.server_version,min(m.started_at) AS started_at FROM replay_patch_lookup l
      JOIN matches m ON m.id=l.match_id
      LEFT JOIN reviewed_server_patch b USING(server_version)
      LEFT JOIN server_patch_archive_checks c ON c.server_version=l.server_version
      WHERE l.status='header_read' AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND b.server_version IS NULL
        AND (c.next_check_at IS NULL OR c.next_check_at<=now())
        AND NOT EXISTS(SELECT 1 FROM server_patch_archive_checks WHERE status='rate_limited' AND next_check_at>now())
      GROUP BY l.server_version,c.next_check_at ORDER BY c.next_check_at NULLS FIRST,l.server_version LIMIT 1
    ), claimed AS (
      INSERT INTO server_patch_archive_checks AS c(server_version,attempts,status,next_check_at)
      SELECT server_version,1,'checking',now()+interval '5 minutes' FROM candidate
      ON CONFLICT(server_version) DO UPDATE SET attempts=c.attempts+1,status='checking',next_check_at=EXCLUDED.next_check_at
      WHERE c.next_check_at<=now() RETURNING server_version,attempts
    ) SELECT * FROM claimed JOIN candidate USING(server_version)`.execute(db)).rows[0];
  if(!task)return 'idle';
  const version=task.server_version;
  const claim=sql`server_version=${version} AND attempts=${task.attempts} AND status='checking'`;
  let result;
  try{result=await inspect(version,task.started_at);}
  catch(error){
    const status=error instanceof ArchiveLimit?'rate_limited':'failed';
    const wait=error instanceof ArchiveLimit?error.waitMs:3600000;
    await sql`UPDATE server_patch_archive_checks SET status=${status},checked_at=clock_timestamp(),
      next_check_at=clock_timestamp()+${wait}*interval '1 millisecond' WHERE ${claim}`.execute(db);
    return status;
  }
  if(!result){
    await sql`UPDATE server_patch_archive_checks SET status='unresolved',checked_at=clock_timestamp(),
      next_check_at=clock_timestamp()+interval '1 day' WHERE ${claim}`.execute(db);
    return 'unresolved';
  }
  const proof=result;
  return db.transaction().execute(async tx=>{
    if(!(await sql`SELECT 1 FROM server_patch_archive_checks WHERE ${claim} FOR UPDATE`.execute(tx)).rows.length)return 'superseded';
    await sql`INSERT INTO reviewed_server_patch(server_version,patch_label,evidence_ref)
      VALUES(${version},${proof.patchLabel},${'SteamTracking/GameTracking-Dota2@'+proof.revision}) ON CONFLICT DO NOTHING`.execute(tx);
    const actual=(await sql<{patch_label:string}>`SELECT patch_label FROM reviewed_server_patch WHERE server_version=${version}`.execute(tx)).rows[0];
    const status=actual?.patch_label===proof.patchLabel?'confirmed':'conflict';
    await sql`UPDATE server_patch_archive_checks SET checked_at=clock_timestamp(),status=${status},revision=${proof.revision},
      steam_build_id=${proof.steamBuildId},patch_label=${proof.patchLabel},steam_inf_sha256=${proof.steamInfSha256},
      patch_notes_sha256=${proof.patchNotesSha256} WHERE ${claim}`.execute(tx);
    return status;
  });
}

export async function registerServerPatchReview(boss:PgBoss,db:Db){
  const queue='pro-map-server-patch-review';
  await boss.createQueue(queue,{policy:'singleton',retryLimit:0});
  await boss.work(queue,async()=>({status:await reviewNextServerPatch(db)}));
  await boss.schedule(queue,'*/5 * * * *',{},{singletonKey:queue});
}
