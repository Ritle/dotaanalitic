import assert from 'node:assert/strict';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';

const {initialRating,k,minCompletedProMapsPerPlayer}=V1_FEATURE_POLICY;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const ordered=players=>players.toSorted((a,b)=>cmp(BigInt(a.playerId),BigInt(b.playerId)));
export function evidenceMicros(date){
  const parts=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(date);
  assert(parts,'invalid UTC evidence time');
  const nanos=BigInt((parts[2]??'').padEnd(9,'0'));
  return BigInt(Date.parse(parts[1]+'Z'))*1000n+(nanos+999n)/1000n;
}
export function priorSeries(groups,target,availability){
  assert(['at_completion','archived_evidence'].includes(availability));
  const ownMaps=new Set(target.mapIds),cutoff=BigInt(target.cutoffAtUs);
  return groups.filter(group=>group.edition===target.edition&&group.seriesKey!==target.seriesKey)
    .map(group=>({group,release:availability==='at_completion'?group.completed:group.confirmed}))
    .filter(({group,release})=>typeof group.completed==='bigint' && typeof release==='bigint' &&
      group.completed<=release && release<cutoff && group.maps.every(m=>!ownMaps.has(m.matchId)));
}

// Freeze the expectation before map one. The later lineups determine credit only at release.
function seriesEntry(group,entries){
  const {teamAId,teamBId,winnerTeamId,radiantByMap}=group;
  assert(teamAId&&teamBId&&teamAId!==teamBId&&[teamAId,teamBId].includes(winnerTeamId));
  const orderedMaps=entries.toSorted((x,y)=>cmp(x.start,y.start)||cmp(x.id,y.id));
  assert([1,3,5].includes(group.bestOf)&&orderedMaps.length>0&&orderedMaps.length<=group.bestOf,'unverified format');
  const needed=Math.floor(group.bestOf/2)+1,score=[0,0],counts=[new Map(),new Map()];
  let opening,priorEnd;
  for(const map of orderedMaps){
    assert(priorEnd===undefined||priorEnd<=map.start,'overlapping maps of one series');
    priorEnd=map.end;
    const radiant=radiantByMap.get(String(map.id));assert([teamAId,teamBId].includes(radiant),'unbound map side');
    const sides=radiant===teamAId?[map.a,map.b]:[map.b,map.a];
    opening??=sides;
    assert(!score.includes(needed),'extra map after clinch');
    const winner=map.won?radiant:(radiant===teamAId?teamBId:teamAId);
    score[winner===teamAId?0:1]++;
    for(const [i,players] of sides.entries())for(const p of players){
      assert(!counts[1-i].has(p.playerId),'player switched teams within series');
      counts[i].set(p.playerId,1+(counts[i].get(p.playerId)??0));
    }
  }
  assert.equal(score[winnerTeamId===teamAId?0:1],needed,'winner disagrees with verified map results');
  assert.equal(priorEnd,group.completed);
  const allocations=counts.flatMap((side,i)=>[...side.entries()].map(([playerId,n])=>({
    playerId,n,weight:(i===0?1:-1)*n/orderedMaps.length
  })));
  return {id:orderedMaps[0].id,start:orderedMaps[0].start,a:opening[0],b:opening[1],won:winnerTeamId===teamAId,
    allocations,replacement:counts.some(side=>side.size>5)};
}
// The background always updates per map. Tournament updates wait for full series release.
export function replayRolling(background,updates,target,baselineReasons=[],mode='per_map',inspectStart,inspectRatings,inspectFinalPlayers){
  assert(['per_map','per_series'].includes(mode));
  const events=[],seen=new Set(),own=new Set(target.mapIds),cutoff=BigInt(target.cutoffAtUs);
  const replacements=[];
  function mapEntry(map,release){
    const start=BigInt(map.startedAtUs),end=BigInt(map.completedAtUs);
    assert(start<end&&end<=release&&release<cutoff,'map outside availability window');
    assert(!seen.has(map.matchId)&&!own.has(map.matchId)&&map.seriesKey!==target.seriesKey,'duplicate or target map');
    seen.add(map.matchId);
    assert.equal(map.isPro,true);assert.equal(typeof map.teamAWon,'boolean');
    const a=ordered(map.teamA),b=ordered(map.teamB);
    assert(a.length===5&&b.length===5&&new Set([...a,...b].map(p=>p.playerId)).size===10,'invalid lineup');
    return {id:BigInt(map.matchId),start,end,a,b,won:map.teamAWon};
  }
  function schedule(entry,release){
    events.push({at:entry.start,kind:0,entry},{at:release,kind:1,entry});
  }
  for(const map of background){
    const release=BigInt(map.completedAtUs);
    schedule(mapEntry(map,release),release);
  }
  for(const {group,release} of updates){
    assert(group.edition===target.edition&&group.seriesKey!==target.seriesKey&&release>=group.completed);
    assert(group.maps.every(m=>m.seriesKey===group.seriesKey));
    const entries=group.maps.map(map=>mapEntry(map,release));
    if(mode==='per_map'){
      for(const entry of entries)schedule(entry,release);
    }else{
      const entry=seriesEntry(group,entries);
      if(entry.replacement)replacements.push(group.seriesKey);
      schedule(entry,release);
    }
  }
  events.sort((a,b)=>cmp(a.at,b.at)||a.kind-b.kind||cmp(a.entry.id,b.entry.id));
  const states=new Map(),deltas=new Map();
  const state=id=>states.get(id)??{rating:initialRating,n:0};
  const mean=players=>players.reduce((sum,p)=>sum+state(p.playerId).rating,0)/5;
  for(const {entry,kind} of events){
    if(kind===0){
      const meanA=mean(entry.a),meanB=mean(entry.b);
      const delta=k*(Number(entry.won)-eloLink(meanA-meanB));
      deltas.set(entry.id,delta);
      if(inspectStart) inspectStart(entry,delta,playerId=>state(playerId).n,[meanA,meanB]);
      continue;
    }
    const delta=deltas.get(entry.id);assert(Number.isFinite(delta));
    const apply=(playerId,n,weight)=>{
      const prev=state(playerId);
      states.set(playerId,{rating:prev.rating+weight*delta,n:prev.n+n});
    };
    if(entry.allocations){for(const p of entry.allocations)apply(p.playerId,p.n,p.weight);}
    else{for(const [side,sign] of [[entry.a,1],[entry.b,-1]])for(const p of side)apply(p.playerId,1,sign);}
  }
  const minimum=Math.min(...[...target.teamA,...target.teamB].map(p=>state(p.playerId).n));
  const reasons=baselineReasons.filter(r=>r!=='INSUFFICIENT_PLAYER_HISTORY');
  if(minimum<minCompletedProMapsPerPlayer)reasons.push('INSUFFICIENT_PLAYER_HISTORY');
  const difference=reasons.length?null:mean(ordered(target.teamA))-mean(ordered(target.teamB));
  if (inspectFinalPlayers) {
    const snapshot = players => ordered(players).map(({playerId, accountId}) => {
      const {rating, n} = state(playerId);
      return {playerId, accountId, rating, completedMaps:n};
    });
    inspectFinalPlayers(snapshot(target.teamA), snapshot(target.teamB));
  }
  if (inspectRatings && difference !== null) {
    const ratings = players => ordered(players).map(player => state(player.playerId).rating);
    inspectRatings(ratings(target.teamA), ratings(target.teamB));
  }
  return {difference,reasons,minimumPlayerMaps:minimum,addedSeries:updates.map(u=>u.group.seriesKey).sort(),
    addedMaps:updates.reduce((n,u)=>n+u.group.maps.length,0),
    ...(mode==='per_series'?{replacementSeries:replacements.sort()}:{})};
}
