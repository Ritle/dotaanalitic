import assert from 'node:assert/strict';
import {readFile,readdir,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {valveMembershipSource} from './series-membership-core.mjs';
import {leagueRosterOriginal,leagueMapOriginal,verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {sha} from './research-inputs.mjs';
import {verifyOrderReceipts} from './dl30-receipt-order.mjs';
import ids from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

const directory='/var/lib/dota-dl30/receipts';
const indexPath='/run/dota-dl30-valve-index/latest.json';
const same=(a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);
const pair=teams=>[...teams].sort().join('/');
const indexFormat='dl30-valve-results-index-v1';

async function verifiedBody(dir,receipt){
  assert.match(receipt.bodySha256,/^[a-f0-9]{64}$/);
  const bytes=await readFile(join(dir,receipt.bodySha256+'.body'));
  assert.equal(sha(bytes),receipt.bodySha256);
  return bytes;
}

export function indexValveGraph(bytes,graph){
  const {rows}=valveMembershipSource(bytes,{file:'graph',url:graph.url,status:200,sha256:graph.bodySha256,fetchedAt:graph.fetchedAt},'graph');
  const infos=JSON.parse(bytes).series_infos;
  const series=new Map(infos.map(s=>[String(s.series_id),s.match_ids.map(String)]));
  const index={graph:{sha256:graph.bodySha256,fetchedAt:graph.fetchedAt},nodes:[]};
  const mapOwners=new Map();
  for(const row of rows)for(const id of row.mapIds)mapOwners.set(id,(mapOwners.get(id)??0)+1);
  for(const row of rows.filter(r=>r.bestOf===3 && !r.teams.includes('0'))){
    const {nodeId,providerSeriesId:seriesId,teams,matches,reportedSeriesStartAt:start}=row;
    const orderedUnique=same(row.mapIds,series.get(seriesId)??[]) &&
      row.mapIds.every(id=>mapOwners.get(id)===1);
    const complete=orderedUnique && !row.reasons.length;
    const firstMapBound=orderedUnique && Boolean(seriesId && start) && matches.length>0 && matches.length<=3 &&
      row.reasons.every(reason=>reason==='SOURCE_NODE_NOT_COMPLETED');
    const node={nodeId,seriesId,teams,matches,start,complete,firstMapBound,details:[]};
    index.nodes.push(node);
  }
  // An entry can appear in the series list before its bracket node is published.
  const located=new Set(index.nodes.map(n=>n.seriesId+'/'+pair(n.teams)));
  index.unplaced=infos.filter(s=>s.series_type===1 &&
    !located.has(String(s.series_id)+'/'+pair([s.team_id_1,s.team_id_2].map(String))))
    .map(s=>({teams:[s.team_id_1,s.team_id_2].map(String),startMs:
      Number.isSafeInteger(s.start_time) && s.start_time>0?s.start_time*1000:null}));
  return index;
}

export async function buildValveIndex(dir=directory){
  const names=(await readdir(dir)).filter(n=>/^receipt-\d+-\d+\.json$/.test(n));
  const receipts=[];
  for(const name of names){
    const r=JSON.parse(await readFile(join(dir,name),'utf8'));
    if(!r.error && r.httpStatus===200)receipts.push(r);
  }
  const graphUrl=leagueRosterOriginal(ids.league);
  const graphs=receipts.filter(r=>r.kind==='graph' && r.url===graphUrl).sort((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt));
  const graph=graphs.at(-1);
  const createdAt=new Date().toISOString();
  const index={format:indexFormat,createdAt,graph:null,nodes:[]};
  if(!graph)return index;
  assert(Date.parse(graph.fetchedAt)<=Date.parse(createdAt));
  const bytes=await verifiedBody(dir,graph);
  Object.assign(index,indexValveGraph(bytes,graph));
  const details=Map.groupBy(receipts.filter(r=>r.kind==='map'),r=>r.url);
  for(const node of index.nodes){
    const {complete,firstMapBound,matches}=node;
    if((!complete && !firstMapBound) || !matches.length)continue;
    const first=matches[0].id,url=leagueMapOriginal(ids.league,first);
    for(const r of details.get(url)??[]){
      const body=await verifiedBody(dir,r);
      const m=verifyValveMapParticipants({bytes:body,encoding:'identity',fetchedAt:r.fetchedAt,sourceUrl:url},ids.league,first);
      const duration=JSON.parse(body).duration;
      assert(Date.parse(r.fetchedAt)<=Date.parse(createdAt));
      node.details.push({id:m.matchId,teams:[m.radiantTeamId,m.direTeamId],start:m.startedAt,duration,
        sha256:r.bodySha256,fetchedAt:r.fetchedAt,lineup:m.players.map(p=>[p.playerSlot,p.accountId])});
    }
  }
  return index;
}

export async function publishValveIndex(){
  const index=await buildValveIndex();
  await writeFile(indexPath+'.next',JSON.stringify(index),{mode:0o640});
  await rename(indexPath+'.next',indexPath);
  return {nodes:index.nodes.length,withDetails:index.nodes.filter(n=>n.details.length).length,graph:index.graph};
}

export async function loadValveIndex(){
  try{
    const index=JSON.parse(await readFile(indexPath,'utf8'));
    const age=Date.now()-Date.parse(index.createdAt);
    if(index.format===indexFormat && age>=0 && age<300000 && index.graph && Array.isArray(index.nodes))return index;
  }catch(error){if(error.code!=='ENOENT')throw error;}
  return null;
}

export function selectValveEvidence(index,page,score,scope='series'){
  const binding=[ids.teams[score.teamA],ids.teams[score.teamB]];
  if(binding.some(t=>!t))return {state:'team_binding_missing'};
  if(!index?.graph)return {state:'graph_pending'};
  const meetings=page.filter(m=>String(m.tournament_id)===ids.stage && String(m.serie_id)==='11243'
    && Array.isArray(m.opponents) && pair(m.opponents.map(o=>String(o?.opponent?.id)))===pair([score.teamA,score.teamB]));
  const nodes=index.nodes.filter(n=>pair(n.teams)===pair(binding));
  if(meetings.length!==1 || String(meetings[0].id)!==score.meetingId || nodes.length>1)return {state:'pair_ambiguous'};
  const node=nodes[0];
  if(scope==='first_map'){
    if(!node?.firstMapBound)return {state:'native_first_map_pending'};
    return {state:'first_map_bound',graph:index.graph,node,bindingSource:ids.sourceSha256};
  }
  if(!node?.complete)return {state:'native_result_pending'};
  return {state:'bound',graph:index.graph,node,bindingSource:ids.sourceSha256};
}

// Keep the v1 provider projection replayable. Only a corroborated, strictly pre-start
// witness can receive a verdict under the two-source policy.
export function applyValveEvidence(provider,{score,witness},match,evidence){
  if(provider.status!=='verified_provider_result')return {...provider,valveState:'awaiting_verified_provider_result'};
  const common={...provider,pandaFirstMapAt:provider.firstMapAt,firstMapAt:null,beforeFirstMap:null,correct:null};
  const pending=(state)=>({...common,reason:'VALVE_CHECK_PENDING',valveState:state});
  if(evidence.state!=='bound')return pending(evidence.state);
  const {node,graph}=evidence,teams=[ids.teams[score.teamA],ids.teams[score.teamB]];
  if(evidence.bindingSource!==ids.sourceSha256 || !teams.every(Boolean) || pair(teams)!==pair(node.teams) ||
      !node.complete || !node.seriesId)return pending('binding_conflict');
  if(Date.parse(graph.fetchedAt)<Date.parse(provider.endedAt))return pending('graph_before_provider_completion');
  const games=match.games.filter(g=>provider.providerGameIds.includes(String(g.id))).sort((a,b)=>a.position-b.position);
  if(games.length!==node.matches.length || games.some((g,i)=>ids.teams[String(g.winner.id)]!==node.matches[i].winner))
    return pending('map_results_conflict');
  // Two independently reported map lengths corroborate the cross-provider game ordering.
  let orderFields={};
  if(games.filter((g,i)=>Number.isSafeInteger(g.length) && g.length>0 && g.length===node.matches[i].duration).length<2){
    if(!evidence.orderProof)return pending('map_order_unconfirmed');
    const proof=evidence.orderProof;
    const status=verifyOrderReceipts(node,games,proof);
    orderFields={mapOrderPolicy:proof.policy,mapOrderStatus:status,mapReceipts:proof.receipts.length};
    if(status!=='matched')return {...pending('map_order_unconfirmed'),...orderFields};
    orderFields.orderEvidenceAt=new Date(Math.max(...proof.receipts.map(r=>Date.parse(r.fetchedAt)))).toISOString();
  }
  const [first]=node.matches;
  const fallback=node.details.length===0?evidence.fallback:null;
  if(!node.details.length && !fallback)return pending('first_map_detail_pending');
  if(fallback?.error)return {...pending('first_map_detail_pending'),fallbackReason:fallback.error};
  if(fallback && (fallback.provider!=='opendota' || fallback.league!==ids.league || fallback.winner!==first.winner ||
    !/^[a-f0-9]{64}$/.test(fallback.sha256) || !Number.isFinite(Date.parse(fallback.fetchedAt))))
    return pending('fallback_detail_conflict');
  const details=fallback?[fallback]:node.details;
  if(!node.start || !Number.isSafeInteger(first.duration) || first.duration<=0 ||
      details.some(d=>d.id!==first.id || pair(d.teams)!==pair(teams) || d.start!==node.start ||
        d.duration!==first.duration || Date.parse(d.start)+1000*d.duration>Date.parse(d.fetchedAt)) ||
      Date.parse(node.start)+1000*first.duration>Date.parse(graph.fetchedAt))
    return pending(fallback?'fallback_detail_conflict':'native_clock_conflict');
  const cutoff=evidenceMicros(node.start)<evidenceMicros(provider.firstMapAt)?node.start:provider.firstMapAt;
  const beforeFirstMap=witness===null?null:evidenceMicros(witness)<evidenceMicros(cutoff);
  const reason=score.status==='skipped'?'SCORE_SKIPPED':witness===null?'WITNESS_MISSING':
    !beforeFirstMap?'NOT_BEFORE_FIRST_MAP':!provider.beforeSchedule?'NOT_BEFORE_SCHEDULE':'TIMELY_CROSSCHECKED_RESULT';
  return {...common,...orderFields,valveState:'corroborated',valveSeriesId:node.seriesId,firstMapId:first.id,valveFirstMapAt:node.start,
    ...(fallback?{clockDetailSource:fallback.provider}:{}),
    firstMapAt:cutoff,beforeFirstMap,reason,correct:reason==='TIMELY_CROSSCHECKED_RESULT'?provider.correct:null};
}
