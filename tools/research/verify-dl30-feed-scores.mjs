import assert from 'node:assert/strict';
import {readSnapshot,sha} from './research-inputs.mjs';
import {candidateId,candidateSpecSha,scoreFrozenInput} from './dl30-feed-scores.mjs';
import {eligibleFeedMeetings} from './dl30-feed-inputs.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {frozenSpec} from './direct-elo-bo3-assessment.mjs';

await frozenSpec();
const operations=new URL(process.env.RESEARCH_DATABASE_URL);
assert.equal(operations.pathname,'/dota_registry');
operations.pathname='/dota_operations_stage';
const utc=expression=>`to_char(${expression} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const {rows}=await readSnapshot(operations.href,db=>db.query(`SELECT i.meeting_id::text,i.team_low::text,i.team_high::text,
  i.body AS input,i.sha256 AS digest,${utc('i.prepared_at')} AS prepared,s.body,s.sha256,
  ${utc('s.written_at')} AS written,${utc('s.start_deadline')} AS deadline,${utc('w.observed_at')} AS witnessed,
  p.snapshot_text,p.snapshot_sha256,${utc('p.recorded_at')} AS "recordedAt",s.scoring_page_id::text AS page
  FROM schedule_feed.bo3_inputs i LEFT JOIN schedule_feed.bo3_research_scores s
    ON (s.meeting_id,s.team_low,s.team_high)=(i.meeting_id,i.team_low,i.team_high) AND s.candidate_id=$1 AND s.spec_sha256=$2
  LEFT JOIN schedule_feed.pages p ON p.id=s.scoring_page_id LEFT JOIN schedule_feed.bo3_score_witnesses w ON w.score_id=s.id
  ORDER BY i.meeting_id,i.team_low,i.team_high`,[candidateId,candidateSpecSha]));
const totals={inputs:rows.length,scored:0,skipped:0,pending:0,witnessedBeforeSchedule:0};
const entries=[];
for(const row of rows){
  if(row.body===null){totals.pending++;continue;}
  const score=scoreFrozenInput(row.input,row.digest);
  assert.equal(sha(row.body),row.sha256);
  assert.deepEqual(JSON.parse(row.body),score);
  assert.equal(score.meetingId,row.meeting_id);
  assert.deepEqual([score.teamA,score.teamB].sort(),[row.team_low,row.team_high].sort());
  const {meetings}=eligibleFeedMeetings(row,row.written);
  const match=meetings.find(m=>m.providerMatchId===score.meetingId);
  assert(match);
  assert.deepEqual(match.opponents.map(t=>t.providerTeamId).sort(),[score.teamA,score.teamB].sort());
  const start=[match.scheduledAt,JSON.parse(row.input).meeting.scheduledAt].sort()[0];
  assert.equal(evidenceMicros(row.deadline),evidenceMicros(start));
  assert(evidenceMicros(row.prepared)<=evidenceMicros(row.written) && evidenceMicros(row.written)<evidenceMicros(start));
  if(row.witnessed)assert(evidenceMicros(row.witnessed)>=evidenceMicros(row.written));
  const timely=Boolean(row.witnessed && evidenceMicros(row.witnessed)<evidenceMicros(start));
  totals[score.status]++;
  if(timely)totals.witnessedBeforeSchedule++;
  entries.push({meetingId:score.meetingId,page:row.page,status:score.status,reasons:score.reasons,
    writtenAt:row.written,observedAt:row.witnessed,witnessedBeforeSchedule:timely});
}
console.log(JSON.stringify({candidateId,specSha256:candidateSpecSha,...totals,entries}));
