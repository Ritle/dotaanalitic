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
    .filter(({group,release})=>release<cutoff&&group.maps.every(m=>!ownMaps.has(m.matchId)));
}

// A map freezes its delta at start. Tournament deltas are applied together at series release.
export function replayRolling(background,updates,target,baselineReasons=[]){
  const events=[],seen=new Set(),own=new Set(target.mapIds),cutoff=BigInt(target.cutoffAtUs);
  function add(map,release){
    const start=BigInt(map.startedAtUs),end=BigInt(map.completedAtUs);
    assert(start<end&&end<=release&&release<cutoff,'map outside availability window');
    assert(!seen.has(map.matchId)&&!own.has(map.matchId)&&map.seriesKey!==target.seriesKey,'duplicate or target map');
    seen.add(map.matchId);
    assert.equal(map.isPro,true);assert.equal(typeof map.teamAWon,'boolean');
    const a=ordered(map.teamA),b=ordered(map.teamB);
    assert(a.length===5&&b.length===5&&new Set([...a,...b].map(p=>p.playerId)).size===10,'invalid lineup');
    const entry={id:BigInt(map.matchId),a,b,won:map.teamAWon};
    events.push({at:start,kind:0,entry},{at:release,kind:1,entry});
  }
  for(const map of background)add(map,BigInt(map.completedAtUs));
  for(const {group,release} of updates){
    assert(group.edition===target.edition&&group.seriesKey!==target.seriesKey&&release>=group.completed);
    assert(group.maps.every(m=>m.seriesKey===group.seriesKey));
    for(const map of group.maps)add(map,release);
  }
  events.sort((a,b)=>cmp(a.at,b.at)||a.kind-b.kind||cmp(a.entry.id,b.entry.id));
  const states=new Map(),deltas=new Map();
  const state=id=>states.get(id)??{rating:initialRating,n:0};
  const mean=players=>players.reduce((sum,p)=>sum+state(p.playerId).rating,0)/5;
  for(const {entry,kind} of events){
    if(kind===0){
      deltas.set(entry.id,k*(Number(entry.won)-eloLink(mean(entry.a)-mean(entry.b))));
      continue;
    }
    const delta=deltas.get(entry.id);assert(Number.isFinite(delta));
    for(const [side,sign] of [[entry.a,1],[entry.b,-1]])for(const p of side){
      const prev=state(p.playerId);
      states.set(p.playerId,{rating:prev.rating+sign*delta,n:prev.n+1});
    }
  }
  const minimum=Math.min(...[...target.teamA,...target.teamB].map(p=>state(p.playerId).n));
  const reasons=baselineReasons.filter(r=>r!=='INSUFFICIENT_PLAYER_HISTORY');
  if(minimum<minCompletedProMapsPerPlayer)reasons.push('INSUFFICIENT_PLAYER_HISTORY');
  const difference=reasons.length?null:mean(ordered(target.teamA))-mean(ordered(target.teamB));
  return {difference,reasons,minimumPlayerMaps:minimum,addedSeries:updates.map(u=>u.group.seriesKey).sort(),
    addedMaps:updates.reduce((n,u)=>n+u.group.maps.length,0)};
}
