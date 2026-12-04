import assert from 'node:assert/strict';
import {readSnapshot,sha} from './research-inputs.mjs';
import {linkSeriesResult,tournamentId} from './dl30-feed-results.mjs';
import {applyValveEvidence} from './dl30-valve-results.mjs';
import {compareFirstMapLineups,frozenAccounts,lineupPolicy} from './dl30-first-map-lineups.mjs';
import {checkRunningFirstMap} from './dl30-running-first-map.mjs';
import {candidateId,candidateSpecSha} from './dl30-feed-scores.mjs';
import {summarizeBO3} from './dl30-results-summary.mjs';

export async function readDl30Revisions(registryUrl, includeHistory=false){
  const operations=new URL(registryUrl);
  assert.equal(operations.pathname,'/dota_registry');
  operations.pathname='/dota_operations_stage';
  const {rows}=await readSnapshot(operations.href,db=>db.query(`SELECT s.id::text AS score_id,s.body,s.sha256,
    r.link_text,r.evidence_text,r.evidence_sha256,r.recorded_at,i.body AS input_body FROM schedule_feed.bo3_research_scores s
    JOIN schedule_feed.bo3_inputs i USING(meeting_id,team_low,team_high)
    LEFT JOIN schedule_feed.bo3_result_revisions r ON r.score_id=s.id ORDER BY s.id,r.id`),{connectionTimeoutMillis:5000,statement_timeout:5000});
  const latest=new Map();
  const histories=new Map();
  let revisions=0;
  for(const row of rows){
    assert.equal(sha(row.body),row.sha256);
    const score=JSON.parse(row.body);
    let sourceFetchedAt=null;
    let link={status:'awaiting_observation'};
    if(row.evidence_text!==null){
      revisions++;
      assert.equal(sha(row.evidence_text),row.evidence_sha256);
      const {source,match,witness,deadline,scoreSha256,valve,lineupPolicy:policy,runningFirstMapPolicy}=JSON.parse(row.evidence_text);
      assert.equal(scoreSha256,row.sha256);
      assert.equal(source.provider,'pandascore');
      sourceFetchedAt=source.fetchedAt;
      assert.equal(source.endpoint,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
      link=linkSeriesResult({score,witness,deadline},match,source.fetchedAt);
      if(valve!==undefined)link=applyValveEvidence(link,{score,witness},match,valve);
      if(runningFirstMapPolicy!==undefined){
        assert.equal(runningFirstMapPolicy,'completed-first-map-v1');
        assert.equal(link.meetingStatus,'running');
        link.runningFirstMap=checkRunningFirstMap(score,match,source,valve);
      }
      if(policy!==undefined){
        assert.equal(policy,lineupPolicy);
        link.lineups=compareFirstMapLineups(score,frozenAccounts(score,row.input_body),link,valve);
      }
      assert.deepEqual(link,JSON.parse(row.link_text));
    }
    const entry={meetingId:score.meetingId,teamA:score.teamA,teamB:score.teamB,scoreStatus:score.status,
      candidateId:score.candidateId,specSha256:score.specSha256,sourceFetchedAt,
      recordedAt:row.recorded_at?.toISOString()??null,...link};
    if(includeHistory){
      if(!histories.has(row.score_id))histories.set(row.score_id,[]);
      histories.get(row.score_id).push(entry);
    }
    latest.set(row.score_id,{entry,score,inputBody:row.input_body});
  }
  const records=[...latest.values()];
  for(const {entry,score,inputBody} of records){
    assert.equal(sha(inputBody),score.inputSha256);
    const {meeting}=JSON.parse(inputBody);
    assert.equal(meeting.providerMatchId,score.meetingId);
    entry.names=Object.fromEntries(meeting.opponents.map(t=>[t.providerTeamId,t.name]));
  }
  return {latest,histories,revisions,records};
}

export function summarizeDl30Records(records){
  return summarizeBO3(records.map(({entry,score})=>({...entry,
    teamAProbability:score.researchTeamAWinProbability,scoreReasons:score.reasons})),candidateId,candidateSpecSha);
}

export async function readDl30Summary(registryUrl){
  const {records}=await readDl30Revisions(registryUrl);
  return summarizeDl30Records(records);
}
