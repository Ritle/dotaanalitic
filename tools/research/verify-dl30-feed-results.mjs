import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {readSnapshot,sha} from './research-inputs.mjs';
import {linkSeriesResult,tournamentId} from './dl30-feed-results.mjs';

if(process.argv.length>2){
  const [mode,path,digest,...extra]=process.argv.slice(2);
  assert(mode==='--replay-page' && path && /^[a-f0-9]{64}$/.test(digest) && !extra.length,
    'Usage: verify-dl30-feed-results.mjs [--replay-page ARCHIVED_PAGE RAW_RESPONSE_SHA256]');
  const {format,page}=JSON.parse(await readFile(path,'utf8'));
  assert.equal(format,'dl30-round1-panda-timing-v1');
  assert.equal(page.path,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
  assert.equal(sha(page.raw),digest);
  assert.equal(page.sha256,digest);
  const data=JSON.parse(page.raw);
  assert.equal(data.length,Number(page.total));
  assert(data.length<=100 && new Set(data.map(m=>String(m.id))).size===data.length);
  const finished=data.filter(m=>m.status==='finished');
  const results=finished.map(match=>{
    const [teamA,teamB]=match.opponents.map(t=>String(t.opponent.id));
    const score={meetingId:String(match.id),teamA,teamB,status:'skipped',researchTeamAWinProbability:null};
    const link=linkSeriesResult({score,witness:null,deadline:null},match,page.fetchedAt);
    return {meetingId:score.meetingId,status:link.status,firstMapAt:link.firstMapAt,winnerTeamId:link.winnerTeamId,correct:link.correct};
  });
  console.log(JSON.stringify({mode:'archive',fetchedAt:page.fetchedAt,total:data.length,finished:finished.length,results}));
  process.exit(0);
}
const operations=new URL(process.env.RESEARCH_DATABASE_URL);
assert.equal(operations.pathname,'/dota_registry');
operations.pathname='/dota_operations_stage';
const {rows}=await readSnapshot(operations.href,db=>db.query(`SELECT s.id::text AS score_id,s.body,s.sha256,
  r.link_text,r.evidence_text,r.evidence_sha256 FROM schedule_feed.bo3_research_scores s
  LEFT JOIN schedule_feed.bo3_result_revisions r ON r.score_id=s.id ORDER BY s.id,r.id`));
const latest=new Map();
let revisions=0;
for(const row of rows){
  assert.equal(sha(row.body),row.sha256);
  const score=JSON.parse(row.body);
  let link={status:'awaiting_observation'};
  if(row.evidence_text!==null){
    revisions++;
    assert.equal(sha(row.evidence_text),row.evidence_sha256);
    const {source,match,witness,deadline,scoreSha256}=JSON.parse(row.evidence_text);
    assert.equal(scoreSha256,row.sha256);
    assert.equal(source.provider,'pandascore');
    assert.equal(source.endpoint,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
    link=linkSeriesResult({score,witness,deadline},match,source.fetchedAt);
    assert.deepEqual(link,JSON.parse(row.link_text));
  }
  latest.set(row.score_id,{meetingId:score.meetingId,teamA:score.teamA,teamB:score.teamB,...link});
}
const entries=[...latest.values()];
console.log(JSON.stringify({series:entries.length,revisions,providerVerified:entries.filter(r=>r.status==='verified_provider_result').length,entries}));
