import assert from 'node:assert/strict';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {sha} from './research-inputs.mjs';
import {applyValveEvidence,selectValveEvidence} from './dl30-valve-results.mjs';
import {compareFirstMapLineups,frozenAccounts,hasBothFives,lineupPolicy} from './dl30-first-map-lineups.mjs';
import {resolveRunningFirstMap} from './dl30-running-first-map.mjs';
import {collectOrderReceipts} from './dl30-receipt-order.mjs';

export const tournamentId='22545';
const endpoint='/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1';

export function linkSeriesResult({score,witness,deadline},match,fetchedAt){
  const pending=reason=>({status:'unresolved',reason});
  if(!match)return pending('MEETING_MISSING');
  if(String(match.tournament_id)!==tournamentId || String(match.serie_id)!=='11243' || match.number_of_games!==3)
    return pending('SERIES_SCOPE_CHANGED');
  const expected={id:score.meetingId,teamA:score.teamA,teamB:score.teamB};
  const result=checkPandaSeriesResult(match,expected,fetchedAt);
  if(result.status==='unavailable'){
    const link=pending(result.reason);
    if(result.reason==='SERIES_NOT_FINISHED')link.meetingStatus=match.status;
    return link;
  }
  const first=match.games.find(g=>g.position===1);
  assert.equal(String(first.id),result.providerGameIds[0]);
  const firstMapAt=new Date(first.begin_at).toISOString().slice(0,19)+(first.begin_at.match(/\.\d+/)?.[0]??'')+'Z';
  // Keep the witness precision. Equality is too late, including at a rescheduled start.
  const beforeFirstMap=witness===null?null:evidenceMicros(witness)<evidenceMicros(firstMapAt);
  const beforeSchedule=witness===null?null:evidenceMicros(witness)<evidenceMicros(deadline);
  const p=score.researchTeamAWinProbability;
  const reason=score.status==='skipped'?'SCORE_SKIPPED':witness===null?'WITNESS_MISSING':
    !beforeFirstMap?'NOT_BEFORE_FIRST_MAP':!beforeSchedule?'NOT_BEFORE_SCHEDULE':'TIMELY_PROVIDER_RESULT';
  return {status:'verified_provider_result',reason,firstMapAt,endedAt:result.endedAt,
    providerGameIds:result.providerGameIds,winnerTeamId:result.teamAWon?score.teamA:score.teamB,
    scoreA:result.scoreA,scoreB:result.scoreB,beforeFirstMap,beforeSchedule,warnings:result.warnings,
    correct:reason==='TIMELY_PROVIDER_RESULT' && Number.isFinite(p) && p!==0.5?(p>0.5)===result.teamAWon:null};
}

const utc=field=>`to_char(${field} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function resolveSeriesClocks(provider,target,match,valve,previous,fetchClock,previousOrder){
  const initial=applyValveEvidence(provider,target,match,valve);
  if(initial.valveState==='map_order_unconfirmed' && fetchClock && previousOrder!==undefined){
    valve.orderProof=await collectOrderReceipts(valve.node,previousOrder,previous,fetchClock);
    if(!valve.node.details.length)valve.fallback=valve.orderProof.receipts[0]??null;
    return applyValveEvidence(provider,target,match,valve);
  }
  if(initial.valveState!=='first_map_detail_pending' || !fetchClock)return initial;
  if(previous && !previous.error){
    const cached=applyValveEvidence(provider,target,match,{...valve,fallback:previous});
    if(cached.valveState==='corroborated'){
      valve.fallback=previous;
      return cached;
    }
  }
  valve.fallback=await fetchClock(valve.node);
  return applyValveEvidence(provider,target,match,valve);
}

export async function collectSeriesResults(db,fetchPage,loadIndex=async()=>null,fetchClock=null){
  // Separate client for the provider budget. The lock serializes observations and their revisions.
  await db.query('BEGIN');
  try{
    const {rows:[{locked}]}=await db.query('SELECT pg_try_advisory_xact_lock(22545,11243) AS locked');
    let summary={status:'busy'};
    if(locked){
      const {rows}=await db.query(`SELECT s.id::text,s.body,s.sha256,${utc('w.observed_at')} AS witness,
        ${utc('s.start_deadline')} AS deadline,r.link_text,r.previous_order,c.previous_clock,i.body AS input_body FROM schedule_feed.bo3_research_scores s
        JOIN schedule_feed.bo3_inputs i USING(meeting_id,team_low,team_high)
        LEFT JOIN schedule_feed.bo3_score_witnesses w ON w.score_id=s.id
        LEFT JOIN LATERAL (SELECT link_text,evidence_text::jsonb->'valve'->'orderProof'->'receipts' AS previous_order
          FROM schedule_feed.bo3_result_revisions WHERE score_id=s.id
          ORDER BY id DESC LIMIT 1) r ON true
        LEFT JOIN LATERAL (SELECT evidence_text::jsonb->'valve'->'fallback' AS previous_clock
          FROM schedule_feed.bo3_result_revisions WHERE score_id=s.id AND (link_text::jsonb->>'clockDetailSource'='opendota'
            OR link_text::jsonb->'runningFirstMap'->>'source'='opendota')
          ORDER BY id DESC LIMIT 1) c ON true ORDER BY s.id`);
      summary={status:'no_scores',scores:rows.length,revisions:0,verified:0};
      if(rows.length){
        const {data,source}=await fetchPage();
        assert(source.provider==='pandascore' && source.endpoint===endpoint && /^[a-f0-9]{64}$/.test(source.payloadSha256));
        const matches=new Map(data.map(m=>[String(m.id),m]));
        assert.equal(matches.size,data.length);
        summary.status='checked';
        summary.corroborated=0;
        const index=await loadIndex();
        for(const row of rows){
          assert.equal(sha(row.body),row.sha256);
          const score=JSON.parse(row.body);
          const match=matches.get(score.meetingId)??null;
          const target={score,witness:row.witness,deadline:row.deadline};
          const provider=linkSeriesResult(target,match,source.fetchedAt);
          const running=provider.meetingStatus==='running';
          const valve=running || provider.status==='verified_provider_result'?
            selectValveEvidence(index,data,score,running?'first_map':'series'):null;
          const link=await resolveSeriesClocks(provider,target,match,valve,row.previous_clock,fetchClock,row.previous_order??null);
          const expected=frozenAccounts(score,row.input_body);
          if(running)link.runningFirstMap=await resolveRunningFirstMap(score,match,source,valve,row.previous_clock,
            hasBothFives(expected)?fetchClock:null);
          const comparisonClock=valve?.orderProof?.receipts[0]??row.previous_clock;
          if(link.valveState==='corroborated' && valve.node.details.length && comparisonClock?.lineup){
            const backup={...valve,node:{...valve.node,details:[]},fallback:comparisonClock};
            if(applyValveEvidence(provider,target,match,backup).valveState==='corroborated')
              valve.comparisonFallback=comparisonClock;
          }
          link.lineups=compareFirstMapLineups(score,expected,link,valve);
          if(link.status==='verified_provider_result')summary.verified++;
          if(link.valveState==='corroborated')summary.corroborated++;
          const body=JSON.stringify(link);
          if(body===row.link_text)continue;
          const evidence=JSON.stringify({source,match,witness:row.witness,deadline:row.deadline,scoreSha256:row.sha256,valve,lineupPolicy,
            ...(link.runningFirstMap?{runningFirstMapPolicy:'completed-first-map-v1'}:{})});
          await db.query(`INSERT INTO schedule_feed.bo3_result_revisions(score_id,fetched_at,link_text,evidence_text,evidence_sha256)
            VALUES($1,$2,$3,$4,$5)`,[row.id,source.fetchedAt,body,evidence,sha(evidence)]);
          summary.revisions++;
        }
      }
    }
    await db.query('COMMIT');
    return summary;
  }catch(error){await db.query('ROLLBACK');throw error;}
}
