import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pinned,readSnapshot,sha} from './research-inputs.mjs';
import {linkSeriesResult,resolveSeriesClocks,tournamentId} from './dl30-feed-results.mjs';
import {applyValveEvidence,buildValveIndex,selectValveEvidence} from './dl30-valve-results.mjs';

if(process.argv.length>2){
  const [mode,path,digest,...options]=process.argv.slice(2);
  const fallbackPath=options.at(-2)==='--round1-fallback'?options.pop():null;
  if(fallbackPath)options.pop();
  const [flag,source,indexDigest]=options;
  assert(mode==='--replay-page' && path && /^[a-f0-9]{64}$/.test(digest) &&
    (options.length===0 || flag==='--valve-receipts' && options.length===2 ||
      flag==='--valve-index' && options.length===3 && /^[a-f0-9]{64}$/.test(indexDigest)),
    'Usage: verify-dl30-feed-results.mjs [--replay-page PAGE SHA256 [--valve-receipts DIR | --valve-index FILE SHA256] [--round1-fallback AUDIT]]');
  const {format,page}=JSON.parse(await readFile(path,'utf8'));
  assert.equal(format,'dl30-round1-panda-timing-v1');
  assert.equal(page.path,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
  assert.equal(sha(page.raw),digest);
  assert.equal(page.sha256,digest);
  const data=JSON.parse(page.raw);
  assert.equal(data.length,Number(page.total));
  assert(data.length<=100 && new Set(data.map(m=>String(m.id))).size===data.length);
  const finished=data.filter(m=>m.status==='finished');
  let index=null;
  if(flag==='--valve-receipts')index=await buildValveIndex(source);
  if(flag==='--valve-index'){
    const bytes=await readFile(source);
    assert.equal(sha(bytes),indexDigest);
    index=JSON.parse(bytes);
    assert.equal(index.format,'dl30-valve-results-index-v1');
    assert(Array.isArray(index.nodes));
  }
  const audit=fallbackPath?await pinned(fallbackPath,'131715a6560fa6bdbccfb351e9d1eef81418c245dfffb14af4e2bce207015049'):null;
  if(audit)assert(index && audit.league==='20635' && audit.format==='dl30-round1-fallback-audit-v1');
  const results=await Promise.all(finished.map(async match=>{
    const [teamA,teamB]=match.opponents.map(t=>String(t.opponent.id));
    const score={meetingId:String(match.id),teamA,teamB,status:'skipped',researchTeamAWinProbability:null};
    const target={score,witness:null,deadline:null};
    const provider=linkSeriesResult(target,match,page.fetchedAt);
    const archivedClock=audit?node=>{
      const first=node.matches[0];
      const row=audit.rows.find(r=>r.mapId===first.id && r.meetingId===score.meetingId);
      if(!row)return null;
      const {openDota:d,valve}=row;
      assert(d.complete && d.matchingResult && d.durationMatches && valve.nodeId===node.nodeId);
      return {id:row.mapId,provider:'opendota',league:audit.league,teams:valve.teamIds,winner:valve.winnerTeamId,
        start:new Date(Date.parse(d.endedAt)-1000*valve.duration).toISOString(),
        duration:valve.duration,fetchedAt:d.fetchedAt,sha256:d.sha};
    }:null;
    const link=index?await resolveSeriesClocks(provider,target,match,selectValveEvidence(index,data,score),null,archivedClock):provider;
    return {meetingId:score.meetingId,status:link.status,valveState:link.valveState,clockDetailSource:link.clockDetailSource,
      firstMapAt:link.firstMapAt,winnerTeamId:link.winnerTeamId,correct:link.correct};
  }));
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
    const {source,match,witness,deadline,scoreSha256,valve}=JSON.parse(row.evidence_text);
    assert.equal(scoreSha256,row.sha256);
    assert.equal(source.provider,'pandascore');
    assert.equal(source.endpoint,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
    link=linkSeriesResult({score,witness,deadline},match,source.fetchedAt);
    if(valve!==undefined)link=applyValveEvidence(link,{score,witness},match,valve);
    assert.deepEqual(link,JSON.parse(row.link_text));
  }
  latest.set(row.score_id,{meetingId:score.meetingId,teamA:score.teamA,teamB:score.teamB,...link});
}
const entries=[...latest.values()];
console.log(JSON.stringify({series:entries.length,revisions,providerVerified:entries.filter(r=>r.status==='verified_provider_result').length,
  corroborated:entries.filter(r=>r.valveState==='corroborated').length,entries}));
