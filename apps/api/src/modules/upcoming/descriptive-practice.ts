import {sql,PlayerHistoryRepository,type Db} from '@dota/db';
import type {SeriesPatchPracticeLineups} from '../../../../../packages/contracts/dist/series/forecast.js';

export async function readDescriptivePractice(db:Db,source:Db,lineups:SeriesPatchPracticeLineups,fromAt:string,checkedAt:string,patchLabel:string){
 try{
  const binding=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   const repo=new PlayerHistoryRepository(tx),a=await repo.bindings(lineups.teamA),b=await repo.bindings(lineups.teamB);
   if(!a||!b)return null;
   return [...a,...b];
  });
  if(!binding||new Set(binding.map(p=>p.accountId)).size!==10)return {status:'unavailable' as const,reason:'IDENTITY_UNAVAILABLE' as const};
  const rows=await source.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
   // Older isolated archives have only OpenDota receipts. Valve evidence lives
   // in its own table; never relabel its provenance as OpenDota.
   const valve=(await sql<{name:string|null}>`SELECT to_regclass('public.descriptive_valve_receipts')::text name`.execute(tx)).rows[0]?.name;
   const valveReceipts=valve?sql`UNION ALL SELECT fetched_at FROM descriptive_valve_receipts
     WHERE match_id=m.id AND provider='valve' AND status='accepted' AND known_at IS NULL`:sql``;
   return (await sql<{id:string;account:string;fetched:Date;patch_label:string|null;reviewed_at:Date|null}>`
    SELECT m.id::text,p.source_account_id::text account,r.fetched_at fetched,
      proof.patch_label,proof.reviewed_at
    FROM matches m JOIN match_players p ON p.match_id=m.id
    JOIN LATERAL (SELECT fetched_at FROM (
      SELECT fetched_at FROM provider_ingest_receipts r WHERE r.canonical_match_id=m.id
        AND r.provider='opendota' AND r.provider_match_id=m.id::text AND r.status='accepted'
      ${valveReceipts}
    ) receipts WHERE fetched_at<=${checkedAt}::timestamptz
      AND fetched_at>m.started_at+make_interval(secs=>m.duration_seconds)
      ORDER BY fetched_at DESC LIMIT 1) r ON true
    LEFT JOIN LATERAL (
      SELECT v.patch_label,v.reviewed_at FROM reviewed_map_patch v
      JOIN replay_patch_lookup h ON h.match_id=v.match_id AND h.status='header_read'
        AND h.server_version=v.server_version AND h.header_sha256=v.header_sha256
      JOIN reviewed_server_patch b ON b.server_version=v.server_version AND b.patch_label=v.patch_label
      LEFT JOIN patches stored ON stored.id=m.patch_id
      WHERE v.match_id=m.id AND v.reviewed_at<=${checkedAt}::timestamptz
        AND h.fetched_at<=v.reviewed_at
        AND h.fetched_at>=m.started_at+make_interval(secs=>m.duration_seconds)
        AND v.evidence_ref='replay_patch_lookup/'||m.id||' '||b.evidence_ref
        AND (m.patch_id IS NULL OR stored.label=v.patch_label)
    ) proof ON true
    WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
      AND m.started_at>=${fromAt}::timestamptz AND m.started_at<${checkedAt}::timestamptz
      AND m.started_at+make_interval(secs=>m.duration_seconds)<${checkedAt}::timestamptz
      AND p.source_account_id::text=ANY(${binding.map(p=>p.accountId)}::text[])
      AND (SELECT count(*)=10 AND count(DISTINCT source_account_id)=10 AND count(DISTINCT hero_id)=10
        AND array_agg(player_slot ORDER BY player_slot)=ARRAY[0,1,2,3,4,128,129,130,131,132]::smallint[]
        FROM match_players WHERE match_id=m.id)
    ORDER BY m.id,p.player_slot LIMIT 5001`.execute(tx)).rows;
  });
  if(rows.length>5000)return {status:'unavailable' as const,reason:'WINDOW_TOO_LARGE' as const};
  const ids=[...new Set(rows.map(r=>r.id))];
  const existing=await db.transaction().execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   return new Set((await sql<{id:string}>`SELECT id::text FROM matches WHERE id=ANY(${ids}::bigint[])`.execute(tx)).rows.map(r=>r.id));
  });
  const selected=rows.filter(r=>!existing.has(r.id));
  // This is retrospective replay evidence, never a reconstructed pre-start input.
  return {status:'ready' as const,source:'descriptive_archive' as const,
   fetchedAt:selected.map(r=>r.fetched.toISOString()).sort().at(-1)??null,
   patchEvidence:{basis:'replay_header' as const,patchLabel,
    reviewedAt:selected.flatMap(r=>r.reviewed_at?[r.reviewed_at.toISOString()]:[]).sort().at(-1)??null},
   mapCount:new Set(selected.map(r=>r.id)).size,
   players:binding.map(p=>{
    const maps=selected.filter(r=>r.account===p.accountId);
    return {playerId:p.playerId,
     knownPatchMaps:new Set(maps.filter(r=>r.patch_label===patchLabel).map(r=>r.id)).size,
     otherPatchMaps:new Set(maps.filter(r=>r.patch_label!==null&&r.patch_label!==patchLabel).map(r=>r.id)).size,
     unknownPatchMaps:new Set(maps.filter(r=>r.patch_label===null).map(r=>r.id)).size};
   })};
 }catch{return {status:'unavailable' as const,reason:'SOURCE_UNAVAILABLE' as const};}
}
