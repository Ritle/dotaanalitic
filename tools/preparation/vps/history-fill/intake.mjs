import assert from 'node:assert/strict';
import {sql} from '../../../../packages/db/dist/index.js';
import {candidate,insertNewMap} from '../../../research/descriptive-vps/feed.mjs';
import {digest} from '../../../research/descriptive-vps/store.mjs';

async function attempt(tx,id,status){
  await sql`INSERT INTO history_intake.attempts(match_id,status,retry_at)
    VALUES(${id},${status},clock_timestamp()+interval '1 day')
    ON CONFLICT(match_id) DO UPDATE SET status=excluded.status,
    checked_at=clock_timestamp(),retry_at=excluded.retry_at`.execute(tx);
}

// Store only the validated normalized protocol; no chat, player profiles or arbitrary raw fields.
// The collector may inspect outcomes, but its logs and public history cannot expose them.
export async function collectAndRelease(tx,candidates,client,summary,verify){
  const [access]=(await sql`SELECT
    NOT has_table_privilege(current_user,'history_intake.maps','UPDATE,DELETE,TRUNCATE,TRIGGER') AS immutable_writer,
    NOT EXISTS(SELECT FROM pg_roles r JOIN pg_namespace n ON n.nspname='history_intake'
      WHERE NOT r.rolsuper AND r.rolname NOT LIKE 'pg_%'
        AND r.oid<>n.nspowner AND r.rolname<>current_user
        AND has_table_privilege(r.oid,'history_intake.maps','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')) AS private_readers`.execute(tx)).rows;
  assert(access.immutable_writer&&access.private_readers,'unsafe_intake_permissions');
  Object.assign(summary,{intakeEnabled:true,collected:0,released:0,releaseInvalid:0,collectionDue:0,storedUnreleased:0});
  const states=(await sql`SELECT q.id::text AS id,m.id IS NOT NULL AS present,
    i.match_id IS NOT NULL AS stored,a.retry_at>clock_timestamp() AS deferred
    FROM unnest(${candidates.map(x=>x.id)}::bigint[]) q(id)
    LEFT JOIN public.matches m ON m.id=q.id
    LEFT JOIN history_intake.maps i ON i.match_id=q.id
    LEFT JOIN history_intake.attempts a ON a.match_id=q.id`.execute(tx)).rows;
  const missing=new Set(states.filter(x=>!x.present&&!x.stored&&!x.deferred).map(x=>x.id));
  const pending=candidates.filter(x=>missing.has(x.id)&&!x.conflict);
  summary.collectionDue=pending.length;
  if(pending.length){
    const leagues=await client.getLeagues(),heroes=await client.getHeroes();
    for(const item of pending.slice(0,3)){
      let detail;
      try{detail=await client.getMatchSource(item.id);}
      catch{
        await attempt(tx,item.id,'deferred');summary.deferred++;break;
      }
      let checked;
      try{checked=verify(detail,item,leagues,heroes,new Date().toISOString());}
      catch{
        await attempt(tx,item.id,'invalid');summary.invalid++;continue;
      }
      const {data}=checked,body=JSON.stringify(data.envelope);
      const catalogue={leagues:[{id:item.league}],heroIds:heroes.data.map(h=>h.id)};
      const evidence={index:item.players,league:item.league,leagues:leagues.source,heroes:heroes.source,
        detail:detail.source,validationRevision:'history-intake-v1'};
      const saved=await sql`INSERT INTO history_intake.maps(match_id,envelope_text,payload_sha256,catalogue,evidence,fetched_at)
        VALUES(${item.id},${body},${digest(body)},${JSON.stringify(catalogue)}::jsonb,
          ${JSON.stringify(evidence)}::jsonb,${data.envelope.fetchedAt})
        ON CONFLICT(match_id) DO NOTHING RETURNING match_id`.execute(tx);
      summary.collected+=saved.rows.length;
    }
  }
  // Publication is separate from collection. Check the current allowlist under the
  // same lock as other archive writers. Include stored maps outside today's active fives.
  await sql`SELECT pg_advisory_xact_lock(20635,743)`.execute(tx);
  const ready=(await sql`SELECT i.match_id::text AS id,i.envelope_text,i.payload_sha256,i.catalogue,
    i.fetched_at,a.exposure_sha256 FROM history_intake.maps i
    JOIN public.descriptive_feed_allowed_maps a USING(match_id)
    LEFT JOIN public.matches m ON m.id=i.match_id
    LEFT JOIN history_intake.attempts t ON t.match_id=i.match_id
    WHERE m.id IS NULL AND (t.status IS DISTINCT FROM 'release_invalid' OR t.retry_at<=clock_timestamp())
    ORDER BY i.collected_at,i.match_id LIMIT 3`.execute(tx)).rows;
  for(const row of ready){
    const p={id:row.id,fetchedAt:row.fetched_at.toISOString(),artifact:row.payload_sha256};
    let data;
    try{
      const bytes=Buffer.from(row.envelope_text);
      assert.equal(digest(bytes),row.payload_sha256,'intake_payload_changed');
      data=candidate(p,{sha256:p.artifact,body:bytes},row.catalogue,new Date().toISOString());
      assert.equal(data.status,'valid','intake_validation_changed');
    }catch{
      // A damaged stored protocol must not roll back collection of unrelated maps.
      await attempt(tx,row.id,'release_invalid');summary.releaseInvalid++;continue;
    }
    await insertNewMap(tx,p,data);
    await sql`INSERT INTO public.history_gap_attempts(match_id,status,retry_at,evidence)
      VALUES(${row.id},'imported',clock_timestamp(),${JSON.stringify({
        intakeSha256:row.payload_sha256,exposureSha256:row.exposure_sha256})}::jsonb)
      ON CONFLICT(match_id) DO UPDATE SET status=excluded.status,checked_at=clock_timestamp(),
        retry_at=excluded.retry_at,evidence=excluded.evidence`.execute(tx);
    summary.released++;summary.imported++;
  }
  summary.storedUnreleased=(await sql`SELECT count(*)::int AS n FROM history_intake.maps i
    LEFT JOIN public.matches m ON m.id=i.match_id WHERE m.id IS NULL`.execute(tx)).rows[0].n;
}
