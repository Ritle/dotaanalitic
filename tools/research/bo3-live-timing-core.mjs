import assert from 'node:assert/strict';
import {valveMembershipSource} from './series-membership-core.mjs';
import {verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';

const clock = Date.parse;
const iso = ms => new Date(ms).toISOString();

export function findLeague(body, plan) {
  assert(Array.isArray(body.infos));
  const matching = body.infos.filter(row => row.name?.trim().toLowerCase() === plan.edition.toLowerCase());
  if (matching.length !== 1) return null;
  const id = String(matching[0].league_id);
  return /^[1-9]\d{0,9}$/.test(id) && !plan.excludedLeagueIds.includes(id) &&
    body.infos.filter(row => String(row.league_id) === id).length === 1 ? id : null;
}

export function projectGraph(bytes, receipt) {
  const {rows} = valveMembershipSource(bytes, receipt, receipt.file);
  const pendingGroups = JSON.parse(bytes).node_groups.slice();
  const markedIncomplete = new Set();
  // The membership parser already validates graph depth, shape and node IDs.
  for (const group of pendingGroups) {
    pendingGroups.push(...group.node_groups);
    for (const node of group.nodes) if (node.is_completed === false) markedIncomplete.add(String(node.node_id));
  }
  return rows.filter(row => row.bestOf === 3).map(row => ({
    nodeId: row.nodeId, teams: row.teams.slice().sort(), matches: row.matches, reasons: row.reasons,
    reportedStartAt: row.reportedSeriesStartAt ?? row.reportedNodeStartAt,
    markedIncomplete: markedIncomplete.has(row.nodeId),
    terminal: row.reasons.length === 0 && Math.max(...row.score) === 2 && Math.min(...row.score) <= 1
  }));
}

export function projectMap(bytes, receipt, league, matchId) {
  return verifyValveMapParticipants({bytes, encoding:'identity', fetchedAt:receipt.fetchedAt, sourceUrl:receipt.url}, league, matchId);
}

function candidateSeries(graph, maps, plan) {
  const games = graph.value.matches.map(match => ({match, detail: maps.get(match.id)}));
  if (games.some(({detail}) => !detail)) return null;
  const {teams} = graph.value;
  const valid = games.every(({match,detail}) => Number.isSafeInteger(match.duration) && match.duration > 0 &&
    teams.includes(detail.value.radiantTeamId) && teams.includes(detail.value.direTeamId));
  if (!valid) return null;
  const periods = games.map(({match,detail}) => {
    const start = clock(detail.value.startedAt);
    return {start, end:start + match.duration * 1000};
  }).sort((a,b) => a.start - b.start);
  const start = periods[0].start;
  const completed = periods.at(-1).end;
  const ready = Math.max(clock(graph.fetchedAt), ...games.map(({detail}) => clock(detail.fetchedAt)));
  if (!(clock(plan.windowStart) <= start && start < clock(plan.windowEnd) && completed <= clock(graph.fetchedAt))) return null;
  if (periods.some((period,i) => i > 0 && periods[i-1].end > period.start)) return null;
  return {nodeId:graph.value.nodeId, teams, startedAt:iso(start), completedAt:iso(completed),
    winnerTeamId:teams.find(team => games.filter(game => game.match.winner === team).length === 2),
    membershipObservedAt:graph.fetchedAt, completeObservedAt:iso(ready),
    mapIds:games.map(({match}) => match.id)};
}

export function summarizeTiming(plan, receipts, expectedSlots) {
  const graphs = new Map(), maps = new Map(), seenNodes = new Map();
  const conflictedMaps = new Set(), conflictedNodes = new Set();
  const unfinishedGraphs = new Map();
  for (const receipt of receipts.toSorted((a,b) => a.fetchedAt.localeCompare(b.fetchedAt))) {
    if (receipt.kind === 'map' && receipt.value) {
      const key = receipt.value.matchId, previous = maps.get(key);
      if (previous && previous.value.projectionSha256 !== receipt.value.projectionSha256) conflictedMaps.add(key);
      if (!previous) maps.set(key, receipt);
    }
    if (receipt.kind === 'graph' && receipt.value) for (const value of receipt.value) {
      seenNodes.set(value.nodeId, value);
      if (!value.terminal) {
        if (value.markedIncomplete) {
          if (!unfinishedGraphs.has(value.nodeId)) unfinishedGraphs.set(value.nodeId, []);
          unfinishedGraphs.get(value.nodeId).push({at:receipt.fetchedAt,teams:value.teams});
        }
        continue;
      }
      const previous = graphs.get(value.nodeId);
      const identity = row => JSON.stringify([row.teams, row.matches.toSorted((a,b) => a.id.localeCompare(b.id))]);
      if (previous && identity(previous.value) !== identity(value)) conflictedNodes.add(value.nodeId);
      if (!previous) graphs.set(value.nodeId, {...receipt, value});
    }
  }
  const mapOwners = new Map();
  for (const {value} of graphs.values()) for (const {id} of value.matches) {
    const owner = mapOwners.get(id);
    if (owner && owner !== value.nodeId) conflictedMaps.add(id);
    mapOwners.set(id, value.nodeId);
  }
  const complete = [...graphs.values()].flatMap(graph => {
    if (conflictedNodes.has(graph.value.nodeId) || graph.value.matches.some(m => conflictedMaps.has(m.id))) return [];
    const series = candidateSeries(graph, maps, plan);
    return series ? [series] : [];
  }).sort((a,b) => a.startedAt.localeCompare(b.startedAt) || a.nodeId.localeCompare(b.nodeId));
  const verified = new Set(complete.map(series => series.nodeId));
  const unresolved = [...seenNodes.values()].filter(value => !verified.has(value.nodeId));
  const lateEvidence = {terminalGraphMapDetailsPending:0, unfinishedGraphObserved:0, noConclusiveGraphReceipt:0};
  const rows = complete.map(series => {
    const target = complete.find(target => target.startedAt >= series.completedAt && target.teams.some(team => series.teams.includes(team)));
    const hasPossibleEarlierSeries = target && unresolved.some(node => node.teams.some(team => series.teams.includes(team)) &&
      (!node.reportedStartAt || (node.reportedStartAt >= series.completedAt && node.reportedStartAt <= target.startedAt)));
    const next = hasPossibleEarlierSeries ? undefined : target;
    const row = {...series, nextNodeId:next?.nodeId ?? null, nextStartedAt:next?.startedAt ?? null,
      preStartEvidence:null, lastUnfinishedGraphObservedAt:null};
    if (!next) return {...row,timing:'unknown'};
    if (series.completeObservedAt < next.startedAt) return {...row,timing:'before_start'};
    if (series.membershipObservedAt < next.startedAt) {
      lateEvidence.terminalGraphMapDetailsPending++;
      row.preStartEvidence = 'terminal_graph_map_details_pending';
    } else {
      const observations = unfinishedGraphs.get(series.nodeId) ?? [];
      const evidence = observations.findLast(({at,teams}) => series.completedAt <= at && at < next.startedAt &&
        teams[0] === series.teams[0] && teams[1] === series.teams[1]);
      row.lastUnfinishedGraphObservedAt = evidence?.at ?? null;
      if (row.lastUnfinishedGraphObservedAt !== null) {
        lateEvidence.unfinishedGraphObserved++;
        row.preStartEvidence = 'unfinished_graph_observed';
      } else {
        lateEvidence.noConclusiveGraphReceipt++;
        row.preStartEvidence = 'no_conclusive_graph_receipt';
      }
    }
    return {...row,timing:'no_complete_receipt_before_start'};
  });
  const successfulGraphSlots = new Set(receipts.filter(r => r.kind === 'graph' && Array.isArray(r.value)).map(r => r.slot)).size;
  const beforeStart = rows.filter(row => row.timing === 'before_start').length;
  const noCompleteReceiptBeforeStart = rows.filter(row => row.timing === 'no_complete_receipt_before_start').length;
  const comparableDeadlines = beforeStart + noCompleteReceiptBeforeStart;
  return {expectedBo3:plan.expectedBo3, observedNodes:seenNodes.size, verifiedBo3:rows.length,
    missingOrUnresolvedBo3:Math.max(0,plan.expectedBo3 - rows.length),
    comparableDeadlines, beforeStart, noCompleteReceiptBeforeStart, lateEvidence,
    documentedBeforeStartRate:comparableDeadlines ? beforeStart / comparableDeadlines : null,
    noVerifiedNextStart:rows.filter(row => row.timing === 'unknown').length,
    expectedSlots, successfulGraphSlots,
    requestAttempts:receipts.length, failures:receipts.filter(r => r.error).length,
    rateLimits:receipts.filter(r => r.httpStatus === 429).length, rows};
}
