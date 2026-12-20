import {sql,PlayerHistoryRepository,type Db} from '@dota/db';
import type {SeriesPatchPracticeLineups} from '../../../../../packages/contracts/dist/series/forecast.js';

export async function readDescriptivePractice(db:Db,source:Db,lineups:SeriesPatchPracticeLineups,fromAt:string,checkedAt:string){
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
   return (await sql<{id:string;account:string;fetched:Date}>`
    SELECT m.id::text,p.source_account_id::text account,r.fetched_at fetched
    FROM matches m JOIN match_players p ON p.match_id=m.id
    JOIN LATERAL (SELECT fetched_at FROM provider_ingest_receipts r WHERE r.canonical_match_id=m.id
      AND r.provider='opendota' AND r.provider_match_id=m.id::text AND r.status='accepted'
      AND r.fetched_at<=${checkedAt}::timestamptz ORDER BY r.fetched_at DESC,r.id DESC LIMIT 1) r ON true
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
  // Patch evidence is not transferred implicitly between databases. Until the
  // separate replay-evidence contract is implemented these are unknown-version maps.
  return {status:'ready' as const,source:'descriptive_archive' as const,
   fetchedAt:selected.map(r=>r.fetched.toISOString()).sort().at(-1)??null,
   mapCount:new Set(selected.map(r=>r.id)).size,
   players:binding.map(p=>({playerId:p.playerId,unknownPatchMaps:new Set(selected.filter(r=>r.account===p.accountId).map(r=>r.id)).size}))};
 }catch{return {status:'unavailable' as const,reason:'SOURCE_UNAVAILABLE' as const};}
}
