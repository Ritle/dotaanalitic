export function syntheticBindings(scopes) {
  // Deliberately separate synthetic native IDs from the real exclusion inventories.
  return scopes.flatMap(({key,slots})=>slots.map(({matchId})=>({
    key,meetingId:matchId,seriesId:String(8000000000000n+BigInt(matchId)),
    mapIds:[0n,1n,2n].map(n=>String(7000000000000n+10n*BigInt(matchId)+n)),complete:true,
  })));
}
