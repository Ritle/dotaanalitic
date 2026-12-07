import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {score} from './bo3-canonical-elo-development.mjs';
import {pinned, sha} from './research-inputs.mjs';

const us = seconds => String(BigInt(seconds)*1000000n);
export function completionIssue(seriesId, context, maps, results) {
  const {winsRequired,mapIds} = context;
  assert([2,3].includes(winsRequired) && mapIds.length && new Set(mapIds).size === mapIds.length);
  const wins = new Map();
  for (const id of mapIds) {
    const m = maps[id], r = results[id];
    if (!m || !r) return 'missing_sibling_evidence';
    assert(m.seriesId === seriesId && typeof r.radiantWon === 'boolean');
    if ([...wins.values()].includes(winsRequired)) return 'played_after_clinch';
    const winner = r.radiantWon ? m.radiant : m.dire;
    wins.set(winner,(wins.get(winner) ?? 0)+1);
  }
  return [...wins.values()].includes(winsRequired) ? null : 'no_clinch';
}
export function frame(meeting, ids, maps, results, owners) {
  const {meetingId,seriesId,edition,cutoff} = meeting;
  const base = {meetingId,seriesId,edition,cutoff};
  if (!meeting.historyQualified) return {...base,status:'opening_history_below_threshold',players:null};
  const bySlot = meeting.players.toSorted((a,b) => a.slot-b.slot);
  assert.deepEqual(bySlot.map(p => p.slot), [0,1,2,3,4,128,129,130,131,132]);
  const players = bySlot.map(({player,account}) => {
    assert(player && owners.get(account) === player);
    return {playerId:player,accountId:account};
  });
  const target = {mapIds:[meeting.openingMap],seriesKey:'opendota:'+seriesId,cutoffAtUs:us(cutoff),
    teamA:players.slice(0,5),teamB:players.slice(5)};
  const available = [], timelyCounts = new Map(), missing = [];
  for (const id of ids) {
    const m = maps[id];
    assert(m && m.seriesId !== seriesId && id !== meeting.openingMap && m.end <= m.seriesEnd && m.seriesEnd < cutoff);
    if (!Object.hasOwn(results,id)) { missing.push(id); continue; }
    const result = results[id];
    assert(typeof result.radiantWon === 'boolean' && Date.parse(result.observedAt) >= m.end*1000);
    const ten = m.accounts.map(accountId => ({accountId,playerId:owners.get(accountId) ?? '-'+accountId}));
    assert.equal(new Set(ten.map(p => p.playerId)).size,10);
    if (Date.parse(result.observedAt) < cutoff*1000) {
      for (const p of ten) timelyCounts.set(p.playerId,(timelyCounts.get(p.playerId) ?? 0)+1);
    }
    available.push({matchId:id,seriesKey:'opendota:'+m.seriesId,startedAtUs:us(m.start),completedAtUs:us(m.end),
      isPro:true,teamAWon:result.radiantWon,teamA:ten.slice(0,5),teamB:ten.slice(5)});
  }
  // Keep the entire registered input set for a replay of the archived model.
  const minimumTimelyMaps = Math.min(...players.map(p => timelyCounts.get(p.playerId) ?? 0));
  if (missing.length) return {...base,status:'background_results_incomplete',missing,minimumTimelyMaps,players:null};
  const ratings = score(available,target);
  return {...base,status:ratings.candidate === null ? 'rating_history_below_threshold' : 'retrospective_ready',
    backgroundMaps:available.length, minimumTimelyMaps,
    players:{radiant:ratings.teamA,dire:ratings.teamB}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [manifest, seriesFile, outcomes, outcomesSha, output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length);
  const results = await pinned(outcomes,outcomesSha);
  const manifestSha = '142a46cb62166449a47828d23dbe05d4fc2b8c3190f80b5500ef2c02fa257c0b';
  assert.equal(results.manifestSha,manifestSha);
  const inputs = await pinned(manifest,manifestSha);
  const seriesSha = '02a6fcbc04752e8431bc3b184e657e27716a63529e0e0d70882c50a02b0a192d';
  const context = await pinned(seriesFile,seriesSha);
  assert.equal(context.manifestSha,manifestSha);
  const {owners} = verifiedLinks(await pinned('.tools/bo3-identity-1452.json',inputs.registrySha256));
  assert(Object.keys(results.outcomes).every(id => Object.hasOwn(inputs.backgroundMaps,id)));
  const heldSeries = {};
  for (const [seriesId, group] of Object.entries(context.series)) {
    const issue = completionIssue(seriesId,group,inputs.backgroundMaps,results.outcomes);
    if (issue) heldSeries[seriesId] = issue;
  }
  const rows = inputs.meetings.map(m => {
    const ids = inputs.backgroundSets[m.backgroundSetSha256] ?? [];
    if (m.historyQualified) assert.equal(sha(JSON.stringify(ids)),m.backgroundSetSha256);
    const accepted = ids.filter(id => {
      const {seriesId} = inputs.backgroundMaps[id];
      assert(context.series[seriesId].mapIds.includes(id));
      return !Object.hasOwn(heldSeries,seriesId);
    });
    return frame(m,accepted,inputs.backgroundMaps,results.outcomes,owners);
  });
  const counts = Object.fromEntries([...Map.groupBy(rows,r => r.status)].map(([key,v]) => [key,v.length]));
  const timelyHistory = rows.filter(r => r.minimumTimelyMaps >= 5).length;
  const bytes = JSON.stringify({format:'bo3-opening-elo-frames-v1',manifestSha,seriesSha,outcomesSha,
    independentEvaluationPerformed:false, heldSeries, counts, timelyHistory, rows})+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log({counts,timelyHistory,sha256:sha(bytes)});
}
