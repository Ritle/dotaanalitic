import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {OpenDotaClient,retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';
import {MatchSchema} from '../../packages/ingestion/dist/opendota/schemas.js';
import {PandaScoreResultClient} from '../../apps/api/dist/modules/scenarios/journal-result-provider.js';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {checkPilotMatch} from './blast-ix-first-map-check.mjs';
import {pinned,saveOnce} from './bo3-history-queue-details.mjs';
import {replay} from './bo3-blast-ix-native-maps.mjs';
import {verifiedSlots} from './bo3-summer-screen.mjs';
import {id,sha} from './exposure-ledger-core.mjs';

const directory='.tools/blast-ix-pilot/results';
const prefix='docs/evidence/s3-09-';
const keys=['1816459','1816460'];
const scopeHash='141410e1160082e14be00e60ea7d263a7dbb45c259035f9dc00c4ff57ea3d17b';
const stopAt=Date.parse('2026-11-24T00:00:00.000Z');
const interval=30*60*1000;
const now=()=>new Date().toISOString();
const json=o=>JSON.stringify(o,null,2)+'\n';
const sorted=ids=>[...ids].sort();

// These four teams already had unambiguous numeric identities in the same edition.
export async function reviewedTeamIds() {
  const {report}=await replay(now());
  const path=prefix+'blast-ix-native-map-sources.json';
  const {sources}=await pinned(path,report.sources[path]);
  const teams=new Map();
  for(const link of report.links){
    const meeting=sources.panda.rows.find(m=>m.id===link.meeting);
    for(const ref of link.maps){
      const row=sources.od.rows.find(m=>m.match_id===ref.nativeMapId);
      for(const side of ['radiant','dire']){
        const provider=meeting.teams.find(t=>t.name===row[side]).id;
        const native=id(row[side+'_team_id']);
        if(teams.has(provider))assert.equal(teams.get(provider),native);
        teams.set(provider,native);
      }
    }
  }
  assert.equal(new Set(teams.values()).size,teams.size);
  return teams;
}

export function providerState(raw,target,fetchedAt){
  assert.equal(String(raw.id),target.matchId);
  assert(String(raw.serie_id)==='11187' && String(raw.league_id)==='5319' && String(raw.tournament_id)===target.stageId);
  assert(raw.videogame?.slug==='dota-2' && raw.number_of_games===3);
  const teams=raw.opponents.map(o=>({id:id(String(o.opponent.id)),name:o.opponent.name}));
  assert.deepEqual(sorted(teams.map(t=>t.id)),sorted(target.teams.map(t=>t.id)));
  if(raw.status!=='finished'){
    assert(['not_started','running','canceled','postponed'].includes(raw.status),'unknown provider status');
    return {status:raw.status};
  }
  const checked=checkPandaSeriesResult(raw,{id:target.matchId,teamA:teams[0].id,teamB:teams[1].id},fetchedAt);
  if(checked.status!=='verified_provider_result')return {status:'unresolved',reason:checked.reason};
  const games=checked.providerGameIds.map(key=>{
    const g=raw.games.find(row=>String(row.id)===key);
    assert(Number.isSafeInteger(g.length) && g.length>0,'missing map duration');
    return {id:key,parent:String(g.match_id),position:g.position,duration:g.length,status:g.status,
      finished:g.finished,forfeit:g.forfeit,beginAt:g.begin_at,winner:String(g.winner.id)};
  });
  return {status:'finished',meeting:{id:target.matchId,league:'5319',edition:'11187',stage:target.stageId,bestOf:3,
    status:'finished',forfeit:false,winner:String(raw.winner_id),beginAt:checked.startedAt,endAt:checked.endedAt,
    teams,results:raw.results.map(r=>({team:String(r.team_id),wins:r.score})),games}};
}

export function nativeMembership(meeting,rows,teams){
  assert(rows.length===meeting.games.length,'incomplete or ambiguous native map set');
  const maps=[...rows].sort((a,b)=>a.start_time-b.start_time);
  const series=id(maps[0].series_id);
  const names=new Map(meeting.teams.map(t=>[id(teams.get(t.id)),t.name]));
  assert.equal(names.size,2);
  const refs=maps.map((r,i)=>{
    assert(r.leagueid==='20208' && r.series_type===1 && r.series_id===series,'unresolved native series membership');
    assert.deepEqual(sorted([r.radiant_team_id,r.dire_team_id]),sorted(names.keys()));
    const game=meeting.games[i];
    assert(r.duration===game.duration && Math.abs(r.start_time*1000-Date.parse(game.beginAt))<=600000,'native map timing differs');
    assert.equal(typeof r.radiant_win,'boolean');
    assert.equal(teams.get(game.winner),r.radiant_win?r.radiant_team_id:r.dire_team_id,'map winner differs');
    return {position:i+1,nativeMapId:id(r.match_id),pandaGameId:game.id,directSeriesId:series};
  });
  assert.equal(new Set(refs.map(r=>r.nativeMapId)).size,maps.length);
  return {membership:{meeting:meeting.id,openDotaSeriesId:series,card:null,maps:refs},
    nativeRows:maps.map(r=>({...r,radiant:names.get(r.radiant_team_id),dire:names.get(r.dire_team_id)}))};
}

async function indexFor(meeting,teams){
  const [a,b]=meeting.teams.map(t=>id(teams.get(t.id)));
  const lo=Math.floor(Date.parse(meeting.games[0].beginAt)/1000)-600;
  const hi=Math.ceil(Date.parse(meeting.endAt)/1000)+600;
  assert(Number.isSafeInteger(lo) && hi>lo && hi-lo<86400);
  // Also fetch every sibling of a candidate series; an extra map makes the match ambiguous.
  const query=`WITH pair AS (SELECT match_id,series_id FROM matches WHERE leagueid=20208 AND start_time BETWEEN ${lo} AND ${hi}
    AND ((radiant_team_id=${a} AND dire_team_id=${b}) OR (radiant_team_id=${b} AND dire_team_id=${a})))
    SELECT match_id::text,series_id::text,leagueid::text,series_type,radiant_team_id::text,dire_team_id::text,
    start_time,duration,radiant_win,count(*) OVER ()::int AS total FROM matches WHERE match_id IN (SELECT match_id FROM pair)
    OR (leagueid=20208 AND series_id IN (SELECT series_id FROM pair WHERE series_id>0)) ORDER BY start_time,match_id LIMIT 10`;
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok){
    const e=new Error('native index HTTP '+response.status);
    e.code='NATIVE_INDEX_HTTP_'+response.status;
    e.retryAfterMs=retryAfterMilliseconds(response.headers.get('retry-after'),Date.now());
    throw e;
  }
  const bytes=await response.text(),body=JSON.parse(bytes);
  assert(body.err===null && Array.isArray(body.rows) && body.rows.every(r=>r.total===body.rows.length));
  return {rows:body.rows,source:{url:url.href,fetchedAt:now(),payloadSha256:sha(bytes)}};
}

async function detailsFor(refs){
  const client=new OpenDotaClient({maxRequests:6,attempts:2});
  const details=[];
  for(const ref of refs){
    const obs=await client.getMatchSource(ref.nativeMapId);
    assert.equal(sha(obs.rawBody),obs.source.payloadSha256);
    const m=MatchSchema.parse(obs.data);
    details.push({endpoint:obs.source.endpoint,fetchedAt:obs.source.fetchedAt,payloadSha256:obs.source.payloadSha256,
      fields:Object.fromEntries(['match_id','leagueid','series_id','series_type','lobby_type','radiant_team_id','dire_team_id','start_time','duration','radiant_win'].map(k=>[k,m[k]??null])),
      slots:(m.players??[]).map(p=>[p.player_slot,p.account_id??null])});
  }
  return details;
}

async function immutable(path,body){
  try{await saveOnce(path,body);}catch(e){if(e.code!=='EEXIST')throw e;assert.equal(sha(await readFile(path)),sha(body));}
}

async function archiveControl(){
  const key='1816457',teams=await reviewedTeamIds();
  const {report}=await replay(now()),link=report.links.find(l=>l.meeting===key);
  const path=prefix+'blast-ix-native-map-sources.json';
  const archive=await pinned(path,report.sources[path]);
  const known=archive.sources.panda.rows.find(r=>r.id===key);
  const client=new PandaScoreResultClient({apiToken:process.env.PANDASCORE_API_TOKEN,maxRequests:2});
  const obs=await client.getMatch(key);
  const state=providerState(obs.data,{matchId:key,teams:known.teams,stageId:known.stage},obs.source.fetchedAt);
  assert.equal(state.status,'finished');
  const index=await indexFor(state.meeting,teams);
  const linked=nativeMembership(state.meeting,index.rows,teams);
  assert.deepEqual(linked.membership.maps.map(r=>r.nativeMapId),link.maps.map(r=>r.nativeMapId));
  const details=await detailsFor(linked.membership.maps);
  for(const d of details){
    const slots=d.slots.toSorted((a,b)=>a[0]-b[0]);
    assert(verifiedSlots(slots),'archive control requires all ten observed players');
    const native=linked.nativeRows.find(r=>r.match_id===String(d.fields.match_id));
    assert.equal(d.fields.start_time,native.start_time);
    assert.equal(d.fields.radiant_win,native.radiant_win);
    assert.equal(d.fields.duration,native.duration);
  }
  console.log(json({matchId:key,checkedAt:now(),providerHash:obs.source.payloadSha256,indexHash:index.source.payloadSha256,
    nativeSeries:linked.membership.openDotaSeriesId,maps:details.map(d=>({mapId:d.fields.match_id,accounts:d.slots.length,detailHash:d.payloadSha256}))}));
}

async function collect(target,client,teams){
  const key=target.matchId,receipt=directory+'/verified-'+key+'.json';
  let saved;
  try{saved=JSON.parse(await readFile(receipt));}
  catch(e){if(e.code!=='ENOENT')throw e;}
  if(saved){
    const evidence=await pinned(directory+'/evidence-'+saved.evidenceSha256+'.json',saved.evidenceSha256);
    assert.deepEqual(saved.result,await checkPilotMatch(key,evidence));
    return {matchId:key,status:'verified',evidenceSha256:saved.evidenceSha256};
  }
  const obs=await client.getMatch(key);
  const {meeting,...state}=providerState(obs.data,target,obs.source.fetchedAt);
  const row={matchId:key,...state,checkedAt:obs.source.fetchedAt,payloadSha256:obs.source.payloadSha256};
  if(!meeting)return row;
  const index=await indexFor(meeting,teams);
  let linked;
  try{linked=nativeMembership(meeting,index.rows,teams);}
  catch{return {...row,status:'awaiting_native_membership',candidateMaps:index.rows.length,indexSha256:index.source.payloadSha256};}
  const evidence={meeting,...linked,details:await detailsFor(linked.membership.maps),
    sources:{pandascore:obs.source,opendotaIndex:index.source}};
  const result=await checkPilotMatch(key,evidence),bytes=json(evidence),digest=sha(bytes);
  await immutable(directory+'/evidence-'+digest+'.json',bytes);
  if(result.maps.some(m=>m.lineup==='unknown'))return {...row,status:'awaiting_player_accounts',evidenceSha256:digest};
  await immutable(receipt,json({evidenceSha256:digest,result}));
  return {...row,status:'verified',evidenceSha256:digest};
}

async function run(mode){
  if(mode==='control')return archiveControl();
  assert(['once','watch'].includes(mode),'expected once or watch');
  const scope=await pinned(prefix+'blast-ix-pilot-scope.json',scopeHash);
  const targets=keys.map(k=>scope.matches.find(m=>m.matchId===k));
  const teams=await reviewedTeamIds();
  for(const t of targets)for(const p of t.teams)id(teams.get(p.id));
  await mkdir(directory,{recursive:true});
  const start=Math.min(...targets.map(t=>Date.parse(t.scheduledAt)));
  if(mode==='watch' && Date.now()<start){
    console.log(json({state:'waiting_for_scheduled_start',matchIds:keys,nextCheckAt:new Date(start).toISOString()}));
    await delay(start-Date.now());
  }
  while(mode==='once' || Date.now()<stopAt){
    const client=new PandaScoreResultClient({apiToken:process.env.PANDASCORE_API_TOKEN,maxRequests:4});
    const rows=[];
    for(const target of targets){
      try{rows.push(await collect(target,client,teams));}
      catch(e){
        rows.push({matchId:target.matchId,status:'retry_required',reason:e.code??e.name,retryAfterMs:e.retryAfterMs??null});
        if(e.retryAfterMs>0 || /rate_limited|HTTP_429/i.test(e.code??''))break;
      }
    }
    const checkedAt=now(),summary={checkedAt,scopeSha256:scopeHash,rows};
    await saveOnce(directory+'/attempt-'+Date.parse(checkedAt)+'.json',json(summary));
    console.log(json(summary));
    const wait=Math.max(interval,...rows.map(r=>r.retryAfterMs??0));
    if(mode==='once' || rows.every(r=>r.status==='verified') || Date.now()+wait>=stopAt)return;
    await delay(wait);
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)await run(process.argv[2]);
