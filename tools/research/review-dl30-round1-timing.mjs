import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {findLeague,projectGraph,projectMap,summarizeTiming} from './bo3-live-timing-core.mjs';

const [journal,pandaPath]=process.argv.slice(2);
assert(journal&&pandaPath,'Expected the VPS receipt directory and the PandaScore evidence file');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const plan=JSON.parse(await readFile(new URL('./bo3-live-timing-plan.json',import.meta.url)));
const pandaBytes=await readFile(pandaPath);
assert.equal(sha(pandaBytes),'180a1e0f2ad3fbd94db0322b6d9b7a538dc087e6df18366cead6f1d20d167532');
const {page}=JSON.parse(pandaBytes);
assert.equal(page.path,'/tournaments/22545/matches?sort=id&per_page=100&page=1');
assert.equal(sha(page.raw),page.sha256);
const meetings=JSON.parse(page.raw);
assert.equal(meetings.length,Number(page.total));
const round=meetings.filter(m=>m.id>=1847840&&m.id<=1847851);
assert.deepEqual(round.map(m=>m.id),Array.from({length:12},(_,i)=>1847840+i));
assert(round.every(m=>m.tournament_id===22545&&!m.forfeit&&m.opponents.length===2));

const files=await readdir(journal);
const receipts=[];
const bodies=new Map();
for(const name of files.filter(n=>/^receipt-\d+-\d+\.json$/.test(n))){
  const receipt=JSON.parse(await readFile(join(journal,name)));
  if(receipt.bodySha256){
    assert.match(receipt.bodySha256,/^[a-f0-9]{64}$/);
    const bytes=await readFile(join(journal,receipt.bodySha256+'.body'));
    assert.equal(sha(bytes),receipt.bodySha256);
    if(receipt.error==='invalid_source_data'&&receipt.kind==='map')assert.equal(JSON.parse(bytes),null);
    if(!receipt.error)bodies.set(receipt.bodySha256,bytes);
  }
  receipts.push(receipt);
}
receipts.sort((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt));
const leagues=receipts.filter(r=>r.kind==='catalogue'&&!r.error).map(r=>findLeague(JSON.parse(bodies.get(r.bodySha256)),plan));
assert.deepEqual(leagues,['20635']);
const league=leagues[0];
const firstTerminal=new Map(), firstMap=new Map();
const successful=receipts.filter(r=>!r.error);
for(const receipt of successful){
  const body=bodies.get(receipt.bodySha256),url=new URL(receipt.url);
  if(receipt.kind==='graph'){
    assert.equal(url.searchParams.get('league_id'),league);
    const rows=projectGraph(body,{url:receipt.url,fetchedAt:receipt.fetchedAt,status:receipt.httpStatus,sha256:receipt.bodySha256,file:'vps-graph'});
    receipt.value=rows;
    for(const node of rows.filter(row=>row.terminal)){
      if(!firstTerminal.has(node.nodeId))firstTerminal.set(node.nodeId,{node,fetchedAt:receipt.fetchedAt});
      const saved=firstTerminal.get(node.nodeId).node;
      assert.deepEqual(node.matches,saved.matches,'Terminal map results changed');
      assert.deepEqual(node.teams,saved.teams,'Terminal team assignment changed');
    }
  }
  if(receipt.kind==='map'){
    const id=url.searchParams.get('match_id');
    const map=projectMap(body,receipt,league,id);
    receipt.value=map;
    if(firstMap.has(id))assert.equal(firstMap.get(id).map.projectionSha256,map.projectionSha256);
    else firstMap.set(id,{map,fetchedAt:receipt.fetchedAt,body:JSON.parse(body)});
  }
}
function played(meeting){
  return meeting.games.filter(game=>game.status==='finished'&&!game.forfeit).sort((a,b)=>a.position-b.position);
}
function seriesSignature(games,winnerOf){
  const first=winnerOf(games[0]);
  return games.map(game=>winnerOf(game)===first);
}
function comparable(meeting,node){
  const games=played(meeting);
  if(games.length!==node.matches.length || games.length<2)return false;
  const nativeWinners=seriesSignature(node.matches,m=>m.winner);
  const shape=seriesSignature(games,g=>g.winner.id).every((winner,i)=>winner===nativeWinners[i]);
  return shape&&games.filter((g,i)=>g.length===node.matches[i].duration).length>=2;
}
const matches=round.map(meeting=>{
  const names=meeting.opponents.map(t=>t.opponent.name);
  const fields={meetingId:String(meeting.id),teams:names,pandaStatus:meeting.status,pandaEndedAt:meeting.end_at};
  if(meeting.status!=='finished')return {...fields,state:'result_pending'};
  const candidates=[...firstTerminal.values()].filter(r=>comparable(meeting,r.node));
  assert.equal(candidates.length,1,'Missing or ambiguous terminal node for '+meeting.id);
  const [{node,fetchedAt}]=candidates;
  assert.equal(meetings.filter(m=>m.status==='finished'&&!m.forfeit&&comparable(m,node)).length,1,'Ambiguous correspondence');
  const games=played(meeting);
  const maps=node.matches.map((native,i)=>{
    const detail=firstMap.get(native.id);
    const base={mapId:native.id,pandaGameId:String(games[i].id),winnerTeamId:native.winner,
      durationMatches:games[i].length===native.duration,pandaEndedAt:games[i].end_at};
    if(!detail)return {...base,detailsObservedAt:null,endedAt:null,detailDelayMs:null};
    const side=detail.map.radiantTeamId===native.winner?'radiant':'dire';
    assert.deepEqual([detail.map.radiantTeamId,detail.map.direTeamId].sort(),node.teams);
    assert.equal(detail.body.tourney[side+'_team_name'].trim().toLowerCase(),
      meeting.opponents.find(t=>t.opponent.id===games[i].winner.id).opponent.name.trim().toLowerCase());
    assert.equal(detail.body.duration,native.duration);
    const ended=Date.parse(detail.map.startedAt)+native.duration*1000;
    const lag=Date.parse(detail.fetchedAt)-ended;
    assert(lag>=0);
    return {...base,detailsObservedAt:detail.fetchedAt,endedAt:new Date(ended).toISOString(),detailDelayMs:lag};
  });
  const resultDelayMs=Date.parse(fetchedAt)-Date.parse(meeting.end_at);
  assert(resultDelayMs>=0);
  return {...fields,nodeId:node.nodeId,winner:names[meeting.opponents.findIndex(t=>t.opponent.id===meeting.winner_id)],
    state:maps.every(m=>m.detailsObservedAt)?'complete':'result_only',resultObservedAt:fetchedAt,resultDelayMs,maps};
});
const observed=matches.filter(m=>m.maps);
assert.equal(new Set(observed.map(m=>m.nodeId)).size,observed.length);
const invalid=receipts.filter(r=>r.kind==='map'&&r.error==='invalid_source_data');
const coverage=summarizeTiming(plan,receipts,432);
const complete=matches.filter(m=>m.state==='complete');
assert.deepEqual(complete.map(m=>m.nodeId),coverage.rows.map(r=>r.nodeId));
const report={format:'dl30-round1-timing-checkpoint-v1',league,pandaFetchedAt:page.fetchedAt,
  lastGraphAt:successful.filter(r=>r.kind==='graph').at(-1).fetchedAt,
  reservedSlots:files.filter(n=>/^slot-/.test(n)).length,graphSuccess:coverage.successfulGraphSlots,
  failedGraphRequests:receipts.filter(r=>r.kind==='graph'&&r.error).length,
  detailRequests:receipts.filter(r=>r.kind==='map').length,
  nullDetailRequests:invalid.length,nullDetailMapIds:new Set(invalid.map(r=>r.url)).size,
  coverage:{scheduled:round.length,results:observed.length,complete:complete.length,
    gameResults:observed.flatMap(m=>m.maps).length,gameDetails:observed.flatMap(m=>m.maps).filter(m=>m.detailsObservedAt).length},
  matches,completeSeries:coverage.rows.map(({nodeId,completedAt,completeObservedAt})=>({nodeId,completedAt,completeObservedAt,
    delayMs:Date.parse(completeObservedAt)-Date.parse(completedAt)}))};
console.log(JSON.stringify(report,null,2));
