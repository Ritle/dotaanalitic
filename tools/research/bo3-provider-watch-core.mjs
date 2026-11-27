import assert from 'node:assert/strict';

const id = x => (typeof x === 'string' || Number.isSafeInteger(x)) && /^[1-9]\d{0,18}$/.test(String(x)) ? String(x) : null;
const sameTeams = (a,b,plan) => new Set([id(a),id(b)]).size === 2 && [id(a),id(b)].every(t => plan.teams.includes(t));
const markers = (key, native, winner = null, detail = false, endedAt = null) =>
  ({key, native, winner, detail, endedAt});
const observedWinner = (win, radiant, dire) => typeof win === 'boolean' ? id(win ? radiant : dire) : null;

function tenPlayers(players, account, hero) {
  if (!Array.isArray(players) || players.length !== 10) return false;
  return [account, hero].every(field => {
    const ids = players.map(p => id(p[field]));
    return ids.every(Boolean) && new Set(ids).size === 10;
  });
}

function valveNode(groups, target) {
  for (const group of groups) {
    const row = group.nodes.find(n => id(n.node_id) === target);
    if (row) return row;
    const nested = valveNode(group.node_groups, target);
    if (nested) return nested;
  }
}

export function project(route, body, plan, target) {
  if (route === 'odLive') {
    assert(Array.isArray(body));
    return {maps:body.filter(m=>id(m.series_id) === plan.series && id(m.league_id) === plan.league &&
      sameTeams(m.team_id_radiant,m.team_id_dire,plan) && id(m.match_id)).map(m=>
      markers(null,id(m.match_id),null,tenPlayers(m.players,'account_id','hero_id')))};
  }
  if (route === 'stratzLive') {
    assert(!body.errors?.length && Array.isArray(body.data?.live?.matches),'graphql_error');
    // The live feed has no series ID. Retain candidates for retrospective
    // intersection with the exact Valve or OpenDota membership only.
    return {maps:body.data.live.matches.filter(m=>id(m.leagueId) === plan.league &&
      sameTeams(m.radiantTeamId,m.direTeamId,plan) && id(m.matchId)).map(m=>
      markers(null,id(m.matchId),null,tenPlayers(m.players,'steamAccountId','heroId')))};
  }
  if (route === 'panda') {
    assert.equal(id(body.id), plan.fixture);
    assert.equal(body.number_of_games, 3);
    const opponents = body.opponents.map(o => id(o.opponent.id));
    const rows = body.games.map(g => {
      assert.equal(id(g.id), plan.games[g.position-1]);
      const winner = id(g.winner?.id);
      // A PandaScore game ID is assigned before play and has a different namespace.
      return markers(String(g.position), null, g.status === 'finished' && opponents.includes(winner) ? winner : null,
        false, g.status === 'finished' && Number.isFinite(Date.parse(g.end_at)) ? new Date(g.end_at).toISOString() : null);
    });
    return {maps:rows, terminal:body.status === 'finished'};
  }
  if (route === 'valve') {
    assert.equal(id(body.info.league_id), plan.league);
    const node = valveNode(body.node_groups, plan.node);
    assert(node && id(node.series_id) === plan.series && sameTeams(node.team_id_1,node.team_id_2,plan));
    const maps = node.matches.flatMap((m,i) => id(m.match_id) ?
      [markers(String(i+1),id(m.match_id),plan.teams.includes(id(m.winning_team_id)) ? id(m.winning_team_id) : null)] : []);
    return {maps, terminal:node.is_completed === true};
  }
  if (route === 'od') {
    body = body.rows;
    assert(Array.isArray(body));
    return {maps:body.filter(m => id(m.series_id) === plan.series && id(m.leagueid) === plan.league &&
      sameTeams(m.radiant_team_id,m.dire_team_id,plan) && id(m.match_id)).map(m =>
      markers(null,id(m.match_id),observedWinner(m.radiant_win,m.radiant_team_id,m.dire_team_id)))};
  }
  if (route.startsWith('stratz')) {
    assert(!body.errors?.length && body.data, 'graphql_error');
    const matches = route === 'stratz' ? (body.data.league?.series ?? []).filter(s => id(s.id) === plan.series).flatMap(s => s.matches) :
      (body.data.match ? [body.data.match] : []);
    return {maps:matches.filter(m => id(m.id) && id(m.leagueId) === plan.league && sameTeams(m.radiantTeamId,m.direTeamId,plan) &&
      (route === 'stratz' || id(m.id) === target)).map(m => markers(null,id(m.id),
      m.endDateTime > 0 ? observedWinner(m.didRadiantWin,m.radiantTeamId,m.direTeamId) : null,
      tenPlayers(m.players,'steamAccountId','heroId'))).map(row=>{
        const m=matches.find(m=>id(m.id)===row.native);
        return {...row,stats:row.detail && Boolean(row.winner) && boxScore(m.players,'goldPerMinute')};
      }), missingLeague:route === 'stratz' && body.data.league === null};
  }
  if (route === 'odDetail') {
    assert.equal(id(body.match_id), target);
    assert(id(body.leagueid) === plan.league && sameTeams(body.radiant_team_id,body.dire_team_id,plan));
    const winner = body.duration>0 ? observedWinner(body.radiant_win,body.radiant_team_id,body.dire_team_id) : null;
    const row=markers(null,target,winner,tenPlayers(body.players,'account_id','hero_id'));
    return {maps:[{...row,stats:row.detail && Boolean(winner) && boxScore(body.players,'gold_per_min'),
      parsed:row.detail && Boolean(winner) && body.players.every(p=>Array.isArray(p.gold_t) && p.gold_t.length>1)}]};
  }
  if (route === 'valveDetail') {
    if (body===null) return {maps:[]};
    assert(id(body.match_id) === target && id(body.tourney?.league_id) === plan.league &&
      sameTeams(body.tourney.radiant_team_id,body.tourney.dire_team_id,plan));
    return {maps:[markers(null,target,null,tenPlayers(body.players,'account_id','hero_id'))]};
  }
  assert.equal(route,'pandaDetail');
  assert.equal(id(body.id),target);
  // The standard Dota game schema exposes provider identities. A paid-only response
  // cannot be assumed to prove ten Steam IDs.
  return {maps:[], paidDetailResponse:true};
}

function boxScore(players,gpm) {
  return players.every(p=>['kills','deaths','assists',gpm].every(k=>Number.isInteger(p[k]) && p[k]>=0));
}

export function tieReceipt(rows, deadline) {
  // Use the latest successful fixture observation before the original boundary.
  const last=rows.filter(r=>r.route==='panda' && r.value && Date.parse(r.at)<deadline)
    .sort((a,b)=>b.at.localeCompare(a.at))[0];
  if(!last) return null;
  const [one,two]=['1','2'].map(key=>last.value.maps.find(m=>m.key===key)?.winner);
  return one && two && one!==two ? last : null;
}
