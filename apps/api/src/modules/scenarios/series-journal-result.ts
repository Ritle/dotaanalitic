import {createHash} from 'node:crypto';
import {sql,type Db,type Executor} from '@dota/db';
import {z} from 'zod';
import type {SeriesJournalSnapshot,SeriesJournalResult} from '../../../../../packages/contracts/dist/series/journal.js';
import {checkPandaSeriesResult} from '../upcoming/series-result.js';
import {PandaResultMatchSchema} from './journal-result-contract.js';

const observation=z.object({data:z.record(z.string(),z.unknown()),source:z.object({
  provider:z.literal('pandascore'),endpoint:z.string(),fetchedAt:z.iso.datetime({offset:true}),
  payloadSha256:z.string().regex(/^[a-f0-9]{64}$/)
})});
type Receipt={id:string;provider_match_id:string;observation_text:string;observation_sha256:string;recorded_at:Date};
type Game={id:string;winnerA:boolean;begin:string;end:string};
type CanonicalMap={id:string;position:number|null;first_id:string;number_verified:boolean;
  winner_a:boolean|null;receipt_id:string|null;began:Date;ended:Date|null};

export function verifiedSeriesMaps(games:Game[],maps:CanonicalMap[]) {
  if(maps.length!==games.length) return null;
  const ordered=[...maps].sort((a,b)=>(a.position??0)-(b.position??0));
  if(ordered[0]?.id!==ordered[0]?.first_id || new Set(maps.map(m=>m.id)).size!==maps.length) return null;
  const proof=[];
  for(const [i,game] of games.entries()) {
    const m=ordered[i]!;
    const priorEnd=i>0?ordered[i-1]!.ended:null;
    if(m.position!==i+1 || !m.number_verified || !m.receipt_id || m.winner_a!==game.winnerA ||
       !m.ended || (priorEnd && priorEnd>m.began) ||
       m.began.getTime()>=Date.parse(game.end) || m.ended.getTime()<=Date.parse(game.begin)) return null;
    proof.push({providerGameId:game.id,matchId:m.id,outcomeReceiptId:m.receipt_id});
  }
  return proof;
}

async function canonicalMaps(db:Executor,owner:string,s:SeriesJournalSnapshot) {
  // An existing reviewed schedule binding identifies the first Dota map and its
  // OpenDota series. Its schedule target also fixes the provider-to-local team IDs.
  const {rows}=await sql<CanonicalMap>`WITH anchor AS (
    SELECT DISTINCT b.match_id,b.provider_series_id,t.record_text::jsonb->'request' q
    FROM v1_schedule_result_bindings b JOIN v1_schedule_targets t
      ON t.owner_user_id=b.owner_user_id AND t.request_id=b.target_request_id
    WHERE b.owner_user_id=${owner}::uuid AND b.provider_match_id=${s.providerMatchId}::bigint
      AND t.record_text::jsonb#>>'{observation,match,eventSeries,providerEventSeriesId}'=${s.editionId}
      AND t.record_text::jsonb#>>'{observation,match,tournament,providerTournamentId}'=${s.tournamentId}
      AND t.record_text::jsonb#>>'{observation,match,league,providerLeagueId}'=${s.leagueId}
      AND t.record_text::jsonb#>>'{observation,match,seriesBestOf}'='3'
  ), target AS (
    SELECT DISTINCT match_id,provider_series_id,q->>'leagueId' league,
      CASE WHEN q->>'providerTeamAId'=${s.teamA.providerTeamId} THEN q->>'teamAId' ELSE q->>'teamBId' END a,
      CASE WHEN q->>'providerTeamAId'=${s.teamA.providerTeamId} THEN q->>'teamBId' ELSE q->>'teamAId' END b
    FROM anchor WHERE ARRAY[q->>'providerTeamAId',q->>'providerTeamBId'] @> ARRAY[${s.teamA.providerTeamId},${s.teamB.providerTeamId}]::text[]
  ), bound AS (
    SELECT t.*,sr.id FROM target t JOIN series sr ON sr.provider='opendota' AND sr.provider_series_id=t.provider_series_id
    WHERE (SELECT count(*) FROM target)=1 AND sr.best_of=3 AND sr.league_id::text=t.league
      AND (SELECT count(*) FROM series s2 WHERE s2.provider='opendota' AND s2.provider_series_id=t.provider_series_id)=1
      AND ARRAY[sr.team_a_id::text,sr.team_b_id::text] @> ARRAY[t.a,t.b]
  )
  SELECT m.id::text,m.map_number AS position,t.match_id::text first_id,m.started_at began,
    m.started_at+make_interval(secs=>m.duration_seconds) ended,
    (SELECT bool_and(f.review_state='accepted' AND f.value=to_jsonb(m.map_number))
      FROM match_field_observations f WHERE f.match_id=m.id AND f.field_name='context.map_number'
      AND f.review_state IN ('accepted','conflict') AND f.availability_class IN ('verified_asof','retrospective_fact')
      AND f.context_sha256 IS NOT NULL AND length(btrim(f.evidence_ref))>0 AND f.recorded_at<=now()
      AND f.fetched_at<=now() AND (f.known_at IS NULL OR f.known_at<=now())) AS number_verified,
    CASE WHEN v.proof->>'teamAId'=t.a AND v.proof->>'teamBId'=t.b THEN (v.proof->>'teamAWon')::boolean
         WHEN v.proof->>'teamBId'=t.a AND v.proof->>'teamAId'=t.b THEN NOT (v.proof->>'teamAWon')::boolean END AS winner_a,
    r.id::text receipt_id
  FROM bound t JOIN matches m ON m.series_id=t.id
  CROSS JOIN LATERAL (SELECT verify_training_outcome(m.id,date_trunc('milliseconds',now()),'radiant') proof OFFSET 0) v
  LEFT JOIN provider_ingest_receipts r ON r.id=(v.proof->>'outcomeReceiptId')::bigint
    AND r.source_payload->>'series_id'=t.provider_series_id AND m.league_id::text=t.league
  LIMIT 4`.execute(db);
  return rows;
}

async function reconcile(db:Executor,owner:string,s:SeriesJournalSnapshot,r:Receipt):Promise<SeriesJournalResult> {
  const invalid={state:'invalid_receipt' as const,receiptId:r.id};
  if(createHash('sha256').update(r.observation_text).digest('hex')!==r.observation_sha256) return invalid;
  let raw:unknown;
  try {raw=JSON.parse(r.observation_text);} catch {return invalid;}
  const parsedObservation=observation.safeParse(raw);
  if(!parsedObservation.success) return invalid;
  const {data,source}=parsedObservation.data;
  if(source.endpoint!=='/matches/'+s.providerMatchId || Date.parse(source.fetchedAt)>r.recorded_at.getTime()) return invalid;
  const provenance={receiptId:r.id,sourceSha256:source.payloadSha256,fetchedAt:source.fetchedAt};
  const sameId=(id:unknown,expected:string)=>id===expected || (typeof id==='number' && Number.isSafeInteger(id) && String(id)===expected);
  if(!sameId(data.serie_id,s.editionId) || !sameId(data.league_id,s.leagueId) || !sameId(data.tournament_id,s.tournamentId))
    return {...provenance,state:'unresolved',reason:'SERIES_SCOPE_CHANGED'};
  const checked=checkPandaSeriesResult(data,{id:s.providerMatchId,teamA:s.teamA.providerTeamId,teamB:s.teamB.providerTeamId},source.fetchedAt);
  if(checked.status==='unavailable') return {...provenance,state:'unresolved',reason:checked.reason};
  if(checked.bestOf!==3) return {...provenance,state:'unresolved',reason:'SERIES_FORMAT_UNSUPPORTED'};
  const score={...provenance,scoreA:checked.scoreA,scoreB:checked.scoreB};
  const parsed=PandaResultMatchSchema.parse(data);
  const games=checked.providerGameIds.map(id=>{
    const g=parsed.games!.find(game=>game.id===id)!;
    return {id,winnerA:g.winner!.id===s.teamA.providerTeamId,begin:g.begin_at!,end:g.end_at!};
  });
  const maps=verifiedSeriesMaps(games,await canonicalMaps(db,owner,s));
  return maps?{...score,state:'verified',maps}:{...score,state:'provider',reason:'CANONICAL_MAPS_UNVERIFIED'};
}

export async function readSeriesResults(db:Db,owner:string,snapshots:SeriesJournalSnapshot[]) {
  const results=new Map<string,SeriesJournalResult>();
  if(!snapshots.length) return results;
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const ids=snapshots.map(s=>s.providerMatchId);
    const {rows}=await sql<Receipt>`SELECT r.id::text,r.provider_match_id::text,r.observation_text,r.observation_sha256,r.recorded_at
      FROM unnest(${ids}::bigint[]) m(id) CROSS JOIN LATERAL (
        SELECT * FROM journal_provider_result_receipts WHERE provider_match_id=m.id ORDER BY id DESC LIMIT 1
      ) r`.execute(tx);
    for(const row of rows) {
      const snapshot=snapshots.find(s=>s.providerMatchId===row.provider_match_id)!;
      results.set(row.provider_match_id,await reconcile(tx,owner,snapshot,row));
    }
    return results;
  });
}
