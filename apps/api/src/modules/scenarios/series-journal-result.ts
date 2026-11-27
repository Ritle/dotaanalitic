import {createHash} from 'node:crypto';
import {sql,type Db,type Executor} from '@dota/db';
import {z} from 'zod';
import type {SeriesJournalSnapshot,SeriesJournalResult} from '../../../../../packages/contracts/dist/series/journal.js';
import {checkPandaSeriesResult} from '../upcoming/series-result.js';
import {PandaResultMatchSchema} from './journal-result-contract.js';

import {selectBo3InSnapshot, type FirstMapAnchor} from './bo3-series-evidence.js';

const observation=z.object({data:z.record(z.string(),z.unknown()),source:z.object({
  provider:z.literal('pandascore'),endpoint:z.string(),fetchedAt:z.iso.datetime({offset:true}),
  payloadSha256:z.string().regex(/^[a-f0-9]{64}$/)
})});
type Receipt={id:string;provider_match_id:string;observation_text:string;observation_sha256:string;recorded_at:Date};
type Game={id:string;winnerA:boolean;begin:string;end:string};
type CanonicalMap={id:string;position:number|null;first_id:string|null;number_verified:boolean;
  winner_a:boolean|null;receipt_id:string|null;began:Date;ended:Date|null};

function unverified(reason:string, mapNumber?:number) {
  return {state:'provider' as const,reason,...(mapNumber===undefined?{}:{mapNumber})};
}

export function checkCanonicalMaps(games:Game[],maps:CanonicalMap[]) {
  const ordered=[...maps].sort((a,b)=>(a.position??0)-(b.position??0));
  if(maps.length < games.length) {
    const positions=maps.map(m=>m.position);
    const known=maps.every(m=>m.number_verified && m.position!==null && m.position>=1 && m.position<=games.length)
      && new Set(positions).size===maps.length;
    const missing=games.flatMap((_,i)=>positions.includes(i+1)?[]:[i+1]);
    return unverified('SERIES_MAP_MISSING',known && missing.length===1?missing[0]:undefined);
  }
  if(!games.length || maps.length!==games.length || new Set(maps.map(m=>m.id)).size!==maps.length)
    return unverified('SERIES_MAP_SET_CONFLICT');
  const first=ordered[0]!;
  if(first.first_id!==null && first.id!==first.first_id) return unverified('BINDING_CONFLICT');
  const proof=[];
  for(const [i,game] of games.entries()) {
    const m=ordered[i]!;
    if(m.position!==i+1 || !m.number_verified) return unverified('SERIES_MAP_ORDER_UNVERIFIED');
    const priorEnd=i>0?ordered[i-1]!.ended:null;
    if(!m.ended || !(m.ended>m.began) || (priorEnd && priorEnd>m.began) ||
       m.began.getTime()>=Date.parse(game.end) || m.ended.getTime()<=Date.parse(game.begin))
      return unverified('SERIES_MAP_TIME_CONFLICT',i+1);
    if(!m.receipt_id || m.winner_a===null) return unverified('CANONICAL_MAPS_UNVERIFIED',i+1);
    if(m.winner_a!==game.winnerA) return unverified('SERIES_MAP_WINNER_CONFLICT',i+1);
    proof.push({providerGameId:game.id,matchId:m.id,outcomeReceiptId:m.receipt_id});
  }
  return {state:'verified' as const,maps:proof};
}

export async function readFirstMapAnchors(db:Executor,owner:string,s:Pick<SeriesJournalSnapshot,
  'providerMatchId'|'editionId'|'leagueId'|'tournamentId'|'teamA'|'teamB'>) {
  return (await sql<FirstMapAnchor & {compatible:boolean}>`WITH anchors AS (
    SELECT b.match_id,b.provider_series_id,t.record_text::jsonb->'request' q,
      t.record_text::jsonb#>'{observation,match}' meeting
    FROM v1_schedule_result_bindings b JOIN v1_schedule_targets t
      ON t.owner_user_id=b.owner_user_id AND t.request_id=b.target_request_id
    WHERE b.owner_user_id=${owner}::uuid AND b.provider_match_id=${s.providerMatchId}::bigint
  )
  SELECT DISTINCT match_id::text AS "firstMapId", provider_series_id AS "seriesId", q->>'leagueId' AS "leagueId",
    CASE WHEN q->>'providerTeamAId'=${s.teamA.providerTeamId} THEN q->>'teamAId' ELSE q->>'teamBId' END AS "teamAId",
    CASE WHEN q->>'providerTeamAId'=${s.teamA.providerTeamId} THEN q->>'teamBId' ELSE q->>'teamAId' END AS "teamBId",
    (meeting#>>'{eventSeries,providerEventSeriesId}'=${s.editionId} AND meeting#>>'{tournament,providerTournamentId}'=${s.tournamentId}
      AND meeting#>>'{league,providerLeagueId}'=${s.leagueId} AND meeting->>'seriesBestOf'='3'
      AND ARRAY[q->>'providerTeamAId',q->>'providerTeamBId'] @> ARRAY[${s.teamA.providerTeamId},${s.teamB.providerTeamId}]::text[]
      AND NOT EXISTS(SELECT 1 FROM v1_schedule_result_bindings other WHERE other.owner_user_id=${owner}::uuid
        AND other.provider_series_id=anchors.provider_series_id AND other.provider_match_id<>${s.providerMatchId}::bigint)) AS compatible
  FROM anchors LIMIT 2`.execute(db)).rows;
}

type MapTarget = Omit<FirstMapAnchor,'firstMapId'> & {firstMapId:string|null};

async function canonicalMaps(db:Executor,target:MapTarget) {
  const {rows}=await sql<CanonicalMap>`WITH bound AS (
    SELECT sr.id, sr.provider_series_id, ${target.firstMapId}::text match_id, sr.league_id::text league,
      ${target.teamAId}::text a, ${target.teamBId}::text b
    FROM series sr WHERE sr.provider='opendota' AND sr.provider_series_id=${target.seriesId}
      AND sr.best_of=3 AND sr.league_id=${target.leagueId}::bigint
      AND ARRAY[sr.team_a_id::text,sr.team_b_id::text] @> ARRAY[${target.teamAId},${target.teamBId}]::text[]
      AND (SELECT count(*) FROM series s2 WHERE s2.provider='opendota' AND s2.provider_series_id=sr.provider_series_id)=1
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
    AND m.league_id::text=t.league AND (r.source_payload->>'series_id'=t.provider_series_id OR (
      r.source_payload->>'series_id' IS NULL AND (
        SELECT bool_or(f.provider='valve' AND f.adapter_version='valve-league-bracket-v1'
            AND f.provider_record_id=t.provider_series_id AND f.evidence_ref ~ '^sha256:[a-f0-9]{64}$'
            AND f.context_sha256 IS NOT NULL AND f.availability_class='retrospective_fact'
            AND f.earliest_stage='post_match')
          AND bool_and(f.review_state='accepted' AND f.value IS NOT DISTINCT FROM to_jsonb(t.id))
        FROM match_field_observations f WHERE f.match_id=m.id AND f.field_name='context.series_id'
          AND f.review_state IN ('accepted','conflict') AND f.recorded_at<=now()
          AND f.fetched_at<=now() AND (f.known_at IS NULL OR f.known_at<=now())
      )))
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
  const anchors=await readFirstMapAnchors(db,owner,s);
  const [anchor]=anchors;
  if(anchors.length>1 || (anchor && !anchor.compatible)) return {...score,...unverified('BINDING_CONFLICT')};
  const selection=await selectBo3InSnapshot(db,owner,s,checked,anchor);
  if(selection.status==='unresolved') return {...score,...unverified(selection.reason)};
  const result=checkCanonicalMaps(games,await canonicalMaps(db,selection));
  if(result.state==='provider') return {...score,...result};
  return {...score,...result,seriesId:selection.seriesId,bindingBasis:selection.basis,
    ...('reviewId' in selection?{pairReviewId:selection.reviewId}:{})};
}

export async function seriesResultsInSnapshot(tx:Executor,owner:string,snapshots:SeriesJournalSnapshot[]) {
  const results=new Map<string,SeriesJournalResult>();
  if(!snapshots.length) return results;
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
}

export function readSeriesResults(db:Db,owner:string,snapshots:SeriesJournalSnapshot[]) {
  return db.transaction().setIsolationLevel('repeatable read').execute(tx=>seriesResultsInSnapshot(tx,owner,snapshots));
}
