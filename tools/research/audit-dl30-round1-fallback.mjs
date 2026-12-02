import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {readQualifierStratz,verifyQualifierMap} from '../../apps/worker/dist/qualifier-sources.js';
import {projectGraph} from './bo3-live-timing-core.mjs';

const [checkpointPath,journal,output,...extra]=process.argv.slice(2);
assert(checkpointPath&&journal&&output&&!extra.length,'Expected checkpoint, receipt directory and new report path');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const checkpointBytes=await readFile(checkpointPath);
const checkpointSha=sha(checkpointBytes);
assert.equal(checkpointSha,'fe615bd475d73fde08e7c10e3c7754beba88a4a2df1db04763563dfe5e3a4829');
const checkpoint=JSON.parse(checkpointBytes);
const league=checkpoint.league;
const requested=checkpoint.matches.flatMap(m=>(m.maps??[]).filter(g=>!g.detailsObservedAt).map(g=>({
  ...g,meetingId:m.meetingId,teams:m.teams,nodeId:m.nodeId,resultObservedAt:m.resultObservedAt,
})));
assert.equal(requested.length,11);
assert.equal(new Set(requested.map(g=>g.mapId)).size,11);
const targetIds=new Set(requested.map(g=>g.mapId));
const valve=new Map();
const nullIds=new Set();
for(const name of (await readdir(journal)).filter(n=>/^receipt-\d+-\d+\.json$/.test(n)).sort()){
  const receipt=JSON.parse(await readFile(join(journal,name)));
  if(receipt.fetchedAt>checkpoint.lastGraphAt && receipt.kind==='graph')continue;
  const url=new URL(receipt.url);
  const isNullDetail=receipt.kind==='map'&&receipt.error==='invalid_source_data'&&targetIds.has(url.searchParams.get('match_id'));
  const isGraph=receipt.kind==='graph'&&!receipt.error;
  if(!isGraph&&!isNullDetail)continue;
  assert.equal(url.searchParams.get('league_id'),league);
  assert.match(receipt.bodySha256,/^[a-f0-9]{64}$/);
  const bytes=await readFile(join(journal,receipt.bodySha256+'.body'));
  assert.equal(sha(bytes),receipt.bodySha256);
  if(isNullDetail){
    assert.equal(JSON.parse(bytes),null);
    nullIds.add(url.searchParams.get('match_id'));
    continue;
  }
  const graph=projectGraph(bytes,{url:receipt.url,fetchedAt:receipt.fetchedAt,status:receipt.httpStatus,
    sha256:receipt.bodySha256,file:'vps-graph'});
  for(const node of graph.filter(n=>n.terminal))for(const map of node.matches.filter(g=>targetIds.has(g.id))){
    const evidence={teamIds:node.teams,nodeId:node.nodeId,winnerTeamId:map.winner,duration:map.duration};
    if(valve.has(map.id))assert.deepEqual(evidence,valve.get(map.id));
    else valve.set(map.id,evidence);
  }
}
assert.equal(nullIds.size,requested.length);
assert.equal(valve.size,requested.length);

const local=new URL(process.env.DATABASE_URL??'');
assert(['localhost','127.0.0.1'].includes(local.hostname),'Use local database quota tables');
const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
assert(token,'STRATZ token is required');
const runtime=createProviderRuntime(process.env,2);
const validId=value=>{
  if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
  const id=String(value);
  return /^[1-9][0-9]{0,18}$/.test(id)&&BigInt(id)<=9223372036854775807n?id:null;
};
const validAccount=value=>validId(value)&&Number(value)<4294967295?String(value):null;
const slotList=[0,1,2,3,4,128,129,130,131,132];
function roster(players){
  const valid=players.filter(p=>slotList.includes(p.slot)&&p.account&&p.sideValid);
  const distinctSlots=new Set(valid.map(p=>p.slot)).size;
  const distinctAccounts=new Set(valid.map(p=>p.account)).size;
  return {slots:distinctSlots,complete:players.length===10&&valid.length===10&&distinctSlots===10&&distinctAccounts===10};
}
function sourceResult(map,expected,clock){
  const teams=[map.radiant,map.dire].sort();
  const winner=typeof map.radiantWon==='boolean'?(map.radiantWon?map.radiant:map.dire):null;
  const matchingResult=map.league===league&&winner===expected.winnerTeamId&&teams.every((id,i)=>id===expected.teamIds[i]);
  const endedAt=Number.isSafeInteger(map.start)&&Number.isSafeInteger(map.duration)&&map.duration>0
    ?new Date((map.start+map.duration)*1000).toISOString():null;
  return {matchingResult,durationMatches:map.duration===expected.duration,...roster(map.players),
    endedAt,fetchedAt:clock,observedDelayMs:endedAt?Date.parse(clock)-Date.parse(endedAt):null};
}
function safeError(reason){
  const code=reason?.code??reason?.reason;
  return typeof code==='string'&&/^[a-z_]+$/.test(code)?code:'transport_or_response_error';
}
try{
  const rows=[];
  for(const game of requested){
    const expected=valve.get(game.mapId);
    assert.equal(expected.nodeId,game.nodeId);
    assert.equal(expected.winnerTeamId,game.winnerTeamId);
    const [od,st]=await Promise.allSettled([
      runtime.clientForJob().getMatch(game.mapId),
      readQualifierStratz(runtime.db,token,game.mapId),
    ]);
    const row={mapId:game.mapId,meetingId:game.meetingId,teams:game.teams,valve:expected,
      openDota:null,stratz:null,agreement:null};
    if(od.status==='fulfilled'){
      const {data:m,source}=od.value;
      row.openDota={sha:source.payloadSha256,...sourceResult({
        start:m.start_time,duration:m.duration,league:m.leagueid,radiant:m.radiant_team_id,dire:m.dire_team_id,radiantWon:m.radiant_win,
        players:(m.players??[]).map(p=>({slot:p.player_slot,account:validAccount(p.account_id),sideValid:true})),
      },expected,source.fetchedAt)};
    }else row.openDota={error:safeError(od.reason)};
    if(st.status==='fulfilled'){
      const {map:m,sha:sourceSha,fetchedAt}=st.value;
      assert.equal(String(m.id),game.mapId);
      row.stratz={sha:sourceSha,...sourceResult({
        start:m.startDateTime,duration:m.durationSeconds,league:validId(m.leagueId),radiant:validId(m.radiantTeamId),
        dire:validId(m.direTeamId),radiantWon:m.didRadiantWin,
        players:(m.players??[]).map(p=>({slot:p.playerSlot,account:validAccount(p.steamAccountId),sideValid:p.isRadiant===(p.playerSlot<128)})),
      },expected,fetchedAt)};
    }else row.stratz={error:safeError(st.reason)};
    if(od.status==='fulfilled'&&st.status==='fulfilled'){
      try{
        const m=verifyQualifierMap(od.value.data,st.value.map,league,game.mapId,
          new Date('2026-12-02T00:00:00Z'),new Date('2026-12-03T00:00:00Z'),od.value.source.fetchedAt);
        row.agreement={complete:Boolean(m.radiant.accounts&&m.dire.accounts),sameValveResult:row.openDota.matchingResult&&row.stratz.matchingResult};
      }catch(error){row.agreement={error:safeError(error)};}
    }
    rows.push(row);
    await delay(1450);
  }
  const summary=Object.fromEntries(['openDota','stratz'].map(source=>[source,{
    responses:rows.filter(r=>!r[source].error).length,
    matchingResults:rows.filter(r=>r[source].matchingResult).length,
    complete:rows.filter(r=>r[source].complete).length,
    completeMatchingValve:rows.filter(r=>r[source].complete&&r[source].matchingResult&&r[source].durationMatches&&r[source].observedDelayMs>=0).length,
  }]));
  const joint=rows.filter(r=>r.agreement?.complete&&r.agreement.sameValveResult&&
    r.openDota.durationMatches&&r.stratz.durationMatches).length;
  const report={format:'dl30-round1-fallback-audit-v1',checkpointSha,league,summary,joint,rows};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({summary,joint}));
}finally{await runtime.close();}
