export const validMapList = ids => ids.length >= 3 && ids.length <= 5 &&
  ids.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)) && new Set(ids).size === ids.length;

export const sameIds = (left,right) => left.length === right.length &&
  new Set(left).size === left.length && new Set(right).size === right.length && left.every(id => right.includes(id));

// Clocks on both feeds can differ. Require ordered, pairwise overlapping map intervals.
// A second matching series or a conflicting direct ID leaves the fixture unresolved.
export function findMapGroups(games, rows, league, cutoff) {
  const groups = Map.groupBy(rows.filter(m => String(m.leagueid) === league),m => String(m.series_id));
  const candidates = [];
  for (const [id, group] of groups) {
    if (!/^[1-9]\d*$/.test(id) || group.length !== games.length) continue;
    const ordered = group.toSorted((a,b) => Number(a.start_time)-Number(b.start_time));
    if (!validMapList(ordered.map(m => m.match_id))) continue;
    let previousEnd = 0;
    if (ordered.every((m,i) => {
      const start = Number(m.start_time)*1000, end = start+Number(m.duration)*1000;
      const game = games[i];
      const valid = Number(m.series_type) === 2 && start >= previousEnd && start < end && end < cutoff &&
        start < Date.parse(game.endAt) && end > Date.parse(game.beginAt) &&
        (game.nativeId == null || String(game.nativeId) === m.match_id);
      previousEnd = end;
      return valid;
    })) candidates.push({id,maps:ordered.map(m => m.match_id)});
  }
  return candidates;
}
