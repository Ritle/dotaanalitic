import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';

const dir=process.argv[2];
assert(dir,'Provide a directory with the four immutable V2 inputs');
const publicSummary=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-v2-summary.json',import.meta.url)));
async function readPinned(name,digest) {
  const bytes=await readFile(join(dir,'s3-09-bo3-v2-'+name+'.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),digest,name);
  return JSON.parse(bytes);
}
const [plan,terminal]=await Promise.all([readPinned('registration',publicSummary.planSha256),readPinned('result',publicSummary.resultSha256)]);
assert.equal(terminal.planSha256,publicSummary.planSha256);
const [features,inventory]=await Promise.all([readPinned('features',plan.featuresSha256),readPinned('inventory',plan.inventorySha256)]);
assert.equal(features.inventorySha256,plan.inventorySha256);
const observed=new Map(terminal.evaluation.observed.map(r=>[r.meetingId,r]));
const targets=features.rows.filter(r=>r.status==='ready').sort((a,b)=>a.start-b.start || Number(a.seriesId)-Number(b.seriesId));
assert.equal(observed.size,targets.length);
assert.equal(new Set(targets.map(t=>t.meetingId)).size,targets.length);
const history=inventory.historyMaps.toSorted((a,b)=>a.end-b.end);
const day=86400;
const players=new Map();
function recordMap(map) {
  for(const [slot,id] of map.players.entries()) {
    const player=players.get(id)??{count:0,lastEnd:0,opponents:new Set()};
    player.count++;
    player.lastEnd=map.end;
    for(const opponent of map.players.slice(slot<5?5:0,slot<5?10:5)) player.opponents.add(opponent);
    players.set(id,player);
  }
}
function reachedFrom(id) {
  const reached=new Set([id]);
  for(const account of reached) for(const other of players.get(account).opponents) reached.add(other);
  return reached;
}
let cursor=0;
const rows=targets.map(t=>{
  while(cursor<history.length && history[cursor].end<t.start) recordMap(history[cursor++]);
  const accounts=[...t.a,...t.b];
  assert.deepEqual(accounts.map(id=>players.get(id).count),t.counts);
  const age=accounts.map(id=>(t.start-players.get(id).lastEnd)/day);
  const reached=reachedFrom(t.a[0]);
  const opponentsOfA=new Set(t.a.flatMap(id=>[...players.get(id).opponents]));
  const directPairs=t.a.reduce((n,a)=>n+t.b.filter(b=>players.get(a).opponents.has(b)).length,0);
  const commonOpponent=t.b.some(b=>[...players.get(b).opponents].some(id=>opponentsOfA.has(id)));
  const o=observed.get(t.meetingId);
  assert.equal(o.seriesId,t.seriesId);assert.equal(o.editionId,t.editionId);
  return {meetingId:t.meetingId,editionId:t.editionId,probability:o.directElo,teamAWon:o.teamAWon,
    confidence:Math.max(o.directElo,1-o.directElo),youngestDays:Math.min(...age),oldestDays:Math.max(...age),
    directPairs,commonOpponent,allConnected:accounts.every(id=>reached.has(id))};
});
const summarize=group=>{
  const {n,correct,brier,logLoss}=forecastMetrics(group);
  const meanConfidence=n?group.reduce((s,r)=>s+r.confidence,0)/n:null;
  return {n,correct,meanConfidence,brier,logLoss};
};
function partition(fn) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows,fn)).map(([label,group])=>[label,summarize(group)]));
}
const overall=summarize(rows);
assert.equal(overall.correct,terminal.evaluation.overall.correct);
for(const metric of ['brier','logLoss']) assert(Math.abs(overall[metric]-terminal.evaluation.overall.losses.directElo[metric])<1e-12);
const latestEnd=history.at(-1).end;
const withoutEdition=Object.fromEntries([...new Set(rows.map(r=>r.editionId))].map(id=>[id,summarize(rows.filter(r=>r.editionId!==id))]));
const split=rows.length/2;
assert(Number.isInteger(split));
const ageGroup=r=>r.youngestDays>30?'allOver30Days':r.oldestDays>30?'someOver30Days':'allWithin30Days';
const halves=[rows.slice(0,split),rows.slice(split)];
const report={format:'bo3-v2-error-audit-v1',resultSha256:publicSummary.resultSha256,
  historicalMaps:history.length,lastHistoryEnd:new Date(latestEnd*1000).toISOString(),overall,
  halves:halves.map(group=>({...summarize(group),allTenStale:group.filter(r=>r.youngestDays>30).length})),
  confidence:partition(r=>r.confidence<.6?'50-60':r.confidence<.7?'60-70':r.confidence<.8?'70-80':'80+'),
  age:partition(ageGroup),
  ageCountsByEdition:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.editionId)).map(([id,group])=>
    [id,Object.fromEntries(Object.entries(Object.groupBy(group,ageGroup)).map(([label,members])=>[label,members.length]))])),
  maxAge:partition(r=>r.oldestDays>90?'someOver90Days':'allWithin90Days'),
  directOpponents:partition(r=>r.directPairs?'previouslyFaced':'neverFaced'),
  sharedOpponent:partition(r=>r.commonOpponent?'shared':'none'),
  connectivity:partition(r=>r.allConnected?'allTenConnected':'separateComponents'),
  withoutEdition};
console.log(JSON.stringify(report,null,2));
