// The caller binds the BO3, teams and ordered native map IDs from the verified graph.
// Match the clocks before checking position or winner, including maps won by the same team.
export function auditMapOrder(games,maps){
  if(games.length<2 || games.length>3 || maps.length!==games.length ||
    new Set(games.map(g=>g.id)).size!==games.length || new Set(maps.map(m=>m.id)).size!==maps.length)
    return 'membership_conflict';
  const intervals=maps.map(m=>({end:Date.parse(m.end),start:Date.parse(m.end)-1000*m.duration}));
  if(maps.some((m,i)=>!Number.isSafeInteger(m.duration) || m.duration<=0 ||
    !(intervals[i].end<=Date.parse(m.observedAt))))return 'protocol_missing';
  for(const [index,game] of games.entries()){
    const start=Date.parse(game.begin_at),end=Date.parse(game.end_at);
    if(game.position!==index+1 || !(start<end) || (index && start<Date.parse(games[index-1].end_at)))
      return 'provider_clock_conflict';
    const candidates=intervals.filter(map=>start<map.end && map.start<end);
    if(candidates.length!==1 || candidates[0]!==intervals[index])return 'order_unconfirmed';
    if(!game.winnerId || game.winnerId!==maps[index].winner)return 'winner_conflict';
    if(index && intervals[index].start<intervals[index-1].end)return 'native_clock_conflict';
  }
  return 'matched';
}
