import assert from 'node:assert/strict';
import {readSnapshot,sha} from './research-inputs.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {attachHistory} from './prepare-dl30-upcoming-bo3.mjs';
import {eligibleFeedMeetings} from './dl30-feed-inputs.mjs';
import {resolveHistoryRevision,readPinnedHistory} from './dl30-shared-history.mjs';

const registry=process.env.RESEARCH_DATABASE_URL,operations=new URL(registry);
assert.equal(operations.pathname,'/dota_registry');
operations.pathname='/dota_operations_stage';
const utc=expression=>`to_char(${expression} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const rows=await readSnapshot(operations.href,async db=>(await db.query(`SELECT i.body,i.sha256,i.meeting_id::text,i.team_low::text,
  i.team_high::text,i.page_id::text,i.revision::text,${utc('i.cutoff')} AS cutoff,${utc('i.prepared_at')} AS prepared,
  ${utc('i.scheduled_at')} AS scheduled,${utc('p.recorded_at')} AS "recordedAt",${utc('r.recorded_at')} AS "revisionAt",
  p.snapshot_text,p.snapshot_sha256 FROM schedule_feed.bo3_inputs i JOIN schedule_feed.pages p ON p.id=i.page_id
  JOIN operations_sync.receipts r ON r.revision=i.revision ORDER BY i.meeting_id,i.team_low,i.team_high`)).rows);
const histories=new Map();
const findings=[];
for(const row of rows){
  assert.equal(sha(row.body),row.sha256);
  const input=JSON.parse(row.body),{source,meetings}=eligibleFeedMeetings(row,row.prepared);
  assert(source && !input.forecastIssued && input.format==='dl30-feed-bo3-input-v1');
  assert.equal(row.cutoff,input.inputCutoff);
  assert.equal(input.operationalRevision,row.revision);
  assert(evidenceMicros(row.revisionAt)<=evidenceMicros(row.cutoff));
  assert.equal(input.page.id,row.page_id);
  assert.equal(input.page.sha256,row.snapshot_sha256);
  assert.equal(input.page.recordedAt,row.recordedAt);
  assert.equal(input.page.fetchedAt,source.fetchedAt);
  assert.deepEqual(input.meeting,meetings.find(m=>m.providerMatchId===row.meeting_id));
  assert.deepEqual(input.meeting.opponents.map(t=>t.providerTeamId).sort(),[row.team_low,row.team_high].sort());
  assert.equal(evidenceMicros(row.scheduled),evidenceMicros(input.meeting.scheduledAt));
  assert(evidenceMicros(row.recordedAt)<=evidenceMicros(row.cutoff) && evidenceMicros(row.cutoff)<=evidenceMicros(row.prepared)
    && evidenceMicros(row.prepared)<evidenceMicros(row.scheduled));
  if(input.sides){
    for(const side of input.sides)assert(evidenceMicros(side.selectedAt)<evidenceMicros(row.cutoff));
    const revision=resolveHistoryRevision(input.historyArtifactSha256);
    if(!histories.has(revision))histories.set(revision,await readPinnedHistory(registry,revision));
    const rebuilt=await attachHistory({sides:input.sides,page:input.page,inputCutoff:input.inputCutoff},
      ()=>histories.get(revision),revision);
    for(const key of ['status','reasons','historyArtifactSha256','candidate','feature'])assert.deepEqual(input[key],rebuilt[key]);
  }else assert(input.status==='unavailable' && input.reason && !input.feature);
  findings.push({meetingId:row.meeting_id,pageId:row.page_id,revision:row.revision,
    teams:input.meeting.opponents.map(o=>o.name),preparedAt:row.prepared,scheduledAt:input.meeting.scheduledAt,
    historyArtifactSha256:input.historyArtifactSha256??null,status:input.status,reasons:input.reasons??[input.reason]});
}
const historyRevisions=Object.fromEntries([...Map.groupBy(findings,row=>row.historyArtifactSha256)]
  .filter(([digest])=>digest!==null).map(([digest,group])=>[digest,group.length]));
console.log(JSON.stringify({verified:findings.length,historyRevisions,findings}));
