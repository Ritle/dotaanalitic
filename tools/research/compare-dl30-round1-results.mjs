import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {pinned,sha} from './research-inputs.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {auditMapOrder} from './dl30-map-order-audit.mjs';

const sources={
  panda:['dl30-panda-timing-round1-20261202.json','180a1e0f2ad3fbd94db0322b6d9b7a538dc087e6df18366cead6f1d20d167532'],
  bindings:['dl30-stage-team-links-20261203-r2.json','62e9a722cc948cb3ad5a9232f9deaa8ca7e4b8b47ab50f39f90f9216e1f96a81'],
  checkpoint:['dl30-round1-timing-checkpoint-20261202.json','fe615bd475d73fde08e7c10e3c7754beba88a4a2df1db04763563dfe5e3a4829'],
  fallback:['dl30-round1-fallback-20261202.json','131715a6560fa6bdbccfb351e9d1eef81418c245dfffb14af4e2bce207015049'],
  receipt:['dl30-parallel-timing-round2/graph-117.json','be9bd2dc3cb500cb31c0202cb5a00c7b24bf9657e9785ba4f992b5f323143eca']
};
const same=(a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);

// The graph's series clock is usable only with independent map-level timing for position one.
export function compareFirstClock(pandaAt,graphAt,duration,endObservations){
  if(!graphAt || !Number.isSafeInteger(duration) || duration<=0 || !endObservations.length)
    return {clockStatus:'detail_missing',cutoff:null};
  const nativeMs=Date.parse(graphAt),pandaMs=Date.parse(pandaAt);
  if(!Number.isFinite(nativeMs) || !Number.isFinite(pandaMs) ||
      endObservations.some(end=>Date.parse(end)-duration*1000!==nativeMs))
    return {clockStatus:'native_clock_conflict',cutoff:null};
  return {clockStatus:'corroborated',pandaAt,valveAt:graphAt,deltaSeconds:(pandaMs-nativeMs)/1000,
    cutoff:new Date(Math.min(nativeMs,pandaMs)).toISOString()};
}

export function compareRoundOneMeeting(match,fetchedAt,binding,node,series,checkpoint,fallback){
  assert.equal(String(match.id),binding.meeting);
  assert.equal(match.tournament_id,22545);
  assert.equal(match.serie_id,11243);
  const [a,b]=match.opponents.map(t=>String(t.opponent.id));
  const panda=checkPandaSeriesResult(match,{id:binding.meeting,teamA:a,teamB:b},fetchedAt);
  assert(panda.status==='verified_provider_result' && panda.bestOf===3);
  const teamMap=new Map(binding.teams.map(t=>[t.panda,t.native]));
  const teams=[teamMap.get(a),teamMap.get(b)];
  assert(teams.every(Boolean) && new Set(teams).size===2 && teamMap.size===2);
  assert.equal(node.leagueId,'20635');
  assert.equal(node.providerSeriesId,binding.series);
  assert.equal(String(series.series_id),binding.series);
  assert.equal(checkpoint.meetingId,binding.meeting);
  assert.equal(checkpoint.nodeId,node.nodeId);
  assert(node.bestOf===3 && !node.reasons.length && same(node.teams.toSorted(),teams.toSorted()));
  const games=match.games.filter(g=>panda.providerGameIds.includes(String(g.id))).sort((x,y)=>x.position-y.position);
  assert(same(series.match_ids.map(String),node.mapIds) && same(checkpoint.maps.map(m=>m.mapId),node.mapIds)
    && same(checkpoint.maps.map(m=>m.pandaGameId),panda.providerGameIds),'map membership or order conflict');
  const [first]=node.matches,[detail]=checkpoint.maps;
  const clinchingTeam=node.matches.at(-1).winner;
  assert(node.matches.length>=2 && node.matches.length<=3 &&
    node.matches.slice(0,-1).filter(m=>m.winner===clinchingTeam).length===1 &&
    node.matches.filter(m=>m.winner!==clinchingTeam).length<=1,'invalid BO3 clinch');
  const scores=teams.map(t=>node.score[node.teams.indexOf(t)]);
  const sameScore=same(scores,[panda.scoreA,panda.scoreB]);
  const sameWinner=clinchingTeam===teamMap.get(String(match.winner_id));
  const sameMaps=games.every((g,i)=>teamMap.get(String(g.winner.id))===node.matches[i].winner);
  const observations=[];
  function observe(source,endedAt,fetchedAt){
    assert(Date.parse(endedAt)<=Date.parse(fetchedAt),'first-map detail observed before completion');
    observations.push({source,endedAt});
  }
  if(detail.endedAt && detail.detailsObservedAt)observe('Valve',detail.endedAt,detail.detailsObservedAt);
  if(fallback){
    assert.equal(fallback.mapId,first.id);
    assert.equal(fallback.meetingId,binding.meeting);
    assert.equal(fallback.valve.nodeId,node.nodeId);
    assert.equal(fallback.valve.duration,first.duration);
    assert.equal(fallback.valve.winnerTeamId,first.winner);
    assert(same(fallback.valve.teamIds.toSorted(),teams.toSorted()));
    for(const source of ['openDota','stratz']){
      const evidence=fallback[source];
      if(evidence?.complete){
        assert(evidence.matchingResult && evidence.durationMatches,'first-map identity or duration conflict');
        observe(source,evidence.endedAt,evidence.fetchedAt);
      }
    }
  }
  return {meetingId:binding.meeting,teams:match.opponents.map(t=>t.opponent.name),
    seriesId:binding.series,firstMapId:first.id,pandaScore:[panda.scoreA,panda.scoreB],valveScore:scores,
    sameWinner,sameScore,sameMaps,clockSources:observations.map(o=>o.source),
    ...compareFirstClock(games[0].begin_at,node.reportedSeriesStartAt,first.duration,observations.map(o=>o.endedAt))};
}

async function replay(directory,auditOrder=false){
  const [panda,links,checkpoint,fallback,receipt]=await Promise.all(Object.values(sources).map(([file,hash])=>pinned(join(directory,file),hash)));
  assert.equal(sha(panda.page.raw),panda.page.sha256);
  assert.equal(fallback.checkpointSha,sources.checkpoint[1]);
  assert.equal(links.stageId,'22545');
  assert.equal(links.editionId,'11243');
  assert.equal(links.leagueId,'20635');
  const matches=JSON.parse(panda.page.raw);
  assert.equal(new Set(matches.map(m=>m.id)).size,Number(panda.page.total));
  assert.equal(matches.length,Number(panda.page.total));
  const bytes=await readFile(join(directory,'dl30-parallel-timing-round2',receipt.bodySha256+'.body'));
  const graph=valveMembershipSource(bytes,{file:'graph',url:links.sources.grid.url,status:receipt.httpStatus,
    fetchedAt:receipt.fetchedAt,sha256:receipt.bodySha256},'graph');
  const grid=JSON.parse(bytes);
  function one(rows,predicate){
    const selected=rows.filter(predicate);
    assert.equal(selected.length,1,'missing or ambiguous archived binding');
    return selected[0];
  }
  const rows=matches.filter(m=>m.status==='finished').map(match=>{
    const id=String(match.id);
    const binding=one(links.matched,r=>r.meeting===id);
    const node=one(graph.rows,r=>r.providerSeriesId===binding.series);
    const detail=fallback.rows.filter(r=>r.mapId===node.mapIds[0]);
    assert(detail.length<=1);
    const snapshot=one(checkpoint.matches,m=>m.meetingId===id);
    const result=compareRoundOneMeeting(match,panda.page.fetchedAt,binding,node,one(grid.series_infos,s=>String(s.series_id)===binding.series),
      snapshot,detail[0]);
    if(!auditOrder)return result;
    const games=match.games.filter(g=>g.finished===true).sort((a,b)=>a.position-b.position).map(g=>({...g,
      winnerId:one(binding.teams,t=>t.panda===String(g.winner.id)).native}));
    const maps=node.matches.map((m,i)=>{
      const saved=snapshot.maps[i];
      assert.equal(saved.mapId,m.id);
      if(saved.endedAt)return {...m,end:saved.endedAt,observedAt:saved.detailsObservedAt,source:'Valve'};
      const row=one(fallback.rows,r=>r.mapId===m.id && r.meetingId===id);
      assert.equal(row.valve.nodeId,node.nodeId);
      assert(same(row.valve.teamIds.toSorted(),node.teams.toSorted()));
      assert(row.valve.duration===m.duration && row.valve.winnerTeamId===m.winner);
      const protocol=row.openDota;
      if(!protocol?.complete || !protocol.matchingResult || !protocol.durationMatches)return m;
      return {...m,end:protocol.endedAt,observedAt:protocol.fetchedAt,source:'OpenDota'};
    });
    const status=auditMapOrder(games,maps);
    const swaps=[];
    for(let i=0;i<maps.length;i++)for(let j=i+1;j<maps.length;j++){
      const permuted=[...maps];
      [permuted[i],permuted[j]]=[permuted[j],permuted[i]];
      swaps.push(auditMapOrder(games,permuted));
    }
    return {...result,mapOrder:{status,swaps,maps:maps.map(({id,source},i)=>({
      id,source:source??null,durationMatches:games[i].length===maps[i].duration
    }))}};
  });
  assert.equal(new Set(rows.map(r=>r.seriesId)).size,rows.length);
  return {format:auditOrder?'dl30-round1-map-order-audit-v1':'dl30-round1-series-result-crosscheck-v1',pandaFetchedAt:panda.page.fetchedAt,
    graphFetchedAt:receipt.fetchedAt,graphSha256:receipt.bodySha256,sources,rows};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await replay(process.argv[2]??'.tools',process.argv[3]==='--map-order'),null,2));
