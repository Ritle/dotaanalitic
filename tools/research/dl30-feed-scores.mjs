import assert from 'node:assert/strict';
import spec from '../../docs/evidence/s3-09-direct-elo-bo3-spec.json' with {type:'json'};
import {scoreDirectEloBO3} from './direct-elo-bo3-spec.mjs';
import {sha} from './research-inputs.mjs';
import {historyRevision} from './dl30-shared-history.mjs';

export const candidateId=spec.candidateId;
export const candidateSpecSha=sha(JSON.stringify(spec,null,2)+'\n');
const playerKeys=players=>players.map(p=>p.playerId+'/'+p.accountId).sort();

export function scoreFrozenInput(body,digest){
  assert.equal(sha(body),digest,'input digest mismatch');
  const input=JSON.parse(body),{meeting,feature,sides}=input;
  assert(input.format==='dl30-feed-bo3-input-v1' && input.forecastIssued===false);
  assert(meeting.seriesBestOf===3 && meeting.tournament.providerTournamentId==='22545' &&
    meeting.eventSeries.providerEventSeriesId==='11243' && meeting.status==='not_started');
  const opponents=meeting.opponents.map(t=>t.providerTeamId);
  assert(opponents.length===2 && opponents[0]!==opponents[1]);
  let probability=null;
  if(feature){
    assert.equal(input.candidate,candidateId);
    assert.equal(input.historyArtifactSha256,historyRevision.artifactSha256);
    assert(feature.syntheticOnly===false && feature.featureSchemaVersion===spec.candidate.featureProfile);
    assert.equal(feature.status,input.status);
    assert.deepEqual(feature.reasons,input.reasons);
    assert.deepEqual(sides.map(s=>s.providerTeamId).sort(),[...opponents].sort());
    for(const [index,players] of [feature.teamA,feature.teamB].entries()){
      assert.equal(players.length,5);
      assert.deepEqual(playerKeys(players),playerKeys(sides[index].players));
    }
    probability=scoreDirectEloBO3(meeting.seriesBestOf,feature)?.directElo??null;
  }
  const reasons=input.reasons??[input.reason];
  if(input.status==='ready')assert(Number.isFinite(probability) && probability>=0 && probability<=1 && reasons.length===0);
  else assert(input.status==='unavailable' && probability===null && reasons.length>0 && reasons.every(r=>typeof r==='string' && r.length));
  // Feature sides are sorted by canonical organization ID, independent of schedule order.
  const [teamA,teamB]=sides?sides.map(s=>s.providerTeamId):opponents;
  return {format:'dl30-research-bo3-score-v1',deployable:false,independentEvaluation:false,target:spec.target,
    candidateId,specSha256:candidateSpecSha,meetingId:meeting.providerMatchId,inputSha256:digest,
    featureFingerprint:feature?.fingerprint??null,teamA,teamB,status:probability===null?'skipped':'scored',
    researchTeamAWinProbability:probability,reasons};
}

const latest='(SELECT id FROM schedule_feed.pages ORDER BY fetched_at DESC LIMIT 1)';
const samePair=`p.meeting_id=i.meeting_id::text AND least(p.first_team_id::bigint,p.second_team_id::bigint)=i.team_low
  AND greatest(p.first_team_id::bigint,p.second_team_id::bigint)=i.team_high
  AND p.tournament_id='22545' AND p.edition_id='11243' AND p.best_of=3`;

// Each INSERT commits before a second statement witnesses it. A retry witnesses a previously
// committed score at the actual recovery time, even if the series has since started.
export async function collectFeedScores(db){
  const {rows}=await db.query(`SELECT i.meeting_id::text,i.team_low::text,i.team_high::text,i.body,i.sha256,p.page_id::text
    FROM schedule_feed.pair_observations p JOIN schedule_feed.bo3_inputs i ON ${samePair}
    WHERE p.page_id=${latest} AND clock_timestamp()<least(i.scheduled_at,p.scheduled_at,p.fetched_at+interval '5 minutes')
    AND NOT EXISTS(SELECT FROM schedule_feed.bo3_research_scores s WHERE (s.meeting_id,s.team_low,s.team_high)=
      (i.meeting_id,i.team_low,i.team_high) AND s.candidate_id=$1 AND s.spec_sha256=$2)
    ORDER BY i.meeting_id`,[candidateId,candidateSpecSha]);
  const summary={scored:0,skipped:0,witnessed:0,failed:[]};
  for(const row of rows){
    try {
      const score=scoreFrozenInput(row.body,row.sha256);
      assert.equal(score.meetingId,row.meeting_id);
      assert.deepEqual([score.teamA,score.teamB].sort(),[row.team_low,row.team_high].sort());
      const bytes=JSON.stringify(score);
      const saved=await db.query(`WITH stamp AS MATERIALIZED(SELECT clock_timestamp() AS t)
        INSERT INTO schedule_feed.bo3_research_scores(meeting_id,team_low,team_high,candidate_id,spec_sha256,
          scoring_page_id,written_at,start_deadline,body,sha256)
        SELECT i.meeting_id,i.team_low,i.team_high,$4,$5,p.page_id,t,least(i.scheduled_at,p.scheduled_at),$6,$7
        FROM schedule_feed.bo3_inputs i JOIN schedule_feed.pair_observations p ON ${samePair} CROSS JOIN stamp
        WHERE (i.meeting_id,i.team_low,i.team_high)=($1,$2,$3) AND i.sha256=$8 AND p.page_id=$9 AND p.page_id=${latest}
          AND t>=greatest(i.prepared_at,p.recorded_at) AND t<least(i.scheduled_at,p.scheduled_at,p.fetched_at+interval '5 minutes')
        ON CONFLICT DO NOTHING`,[row.meeting_id,row.team_low,row.team_high,candidateId,candidateSpecSha,bytes,sha(bytes),row.sha256,row.page_id]);
      if(saved.rowCount)summary[score.status]++;
    }catch(error){summary.failed.push({meetingId:row.meeting_id,code:error.code??'invalid_score_input'});}
  }
  const witnesses=await db.query(`INSERT INTO schedule_feed.bo3_score_witnesses(score_id)
    SELECT s.id FROM schedule_feed.bo3_research_scores s WHERE NOT EXISTS
      (SELECT FROM schedule_feed.bo3_score_witnesses w WHERE w.score_id=s.id)
    ON CONFLICT DO NOTHING`);
  summary.witnessed=witnesses.rowCount;
  return summary;
}
