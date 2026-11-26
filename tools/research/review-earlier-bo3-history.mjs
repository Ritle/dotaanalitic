import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';
import {reviewHistoricalBo3} from './review-historical-bo3-exposure.mjs';

const inputSha256 = '1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925';
const slots = [0,1,2,3,4,128,129,130,131,132];

export function lineup(rows) {
  if (rows.length !== slots.length) return null;
  const ordered = [...rows].sort((a,b) => a.player_slot - b.player_slot);
  const accounts = ordered.map(p => p.account_id);
  if (!ordered.every((p,i) => p.player_slot === slots[i] && typeof p.account_id === 'string' &&
    /^[1-9]\d*$/.test(p.account_id) && p.account_id !== '4294967295')) return null;
  return new Set(accounts).size === slots.length ? accounts : null;
}

export function historyWitness(row, target, protectedMaps, targetLeagues, priorSlots) {
  return row.account === target.account && Number.isSafeInteger(row.start_time) &&
    Number.isSafeInteger(row.end_time) && row.start_time > 0 && row.start_time < row.end_time &&
    row.end_time < target.start && ['premium','professional'].includes(row.tier) &&
    !protectedMaps.has(row.match_id) && !targetLeagues.has(row.leagueid) &&
    lineup(priorSlots)?.includes(row.account) === true;
}

export function review(input) {
  const ids = input.leagues.map(l => l.id);
  const inventory = Object.fromEntries(Object.entries(input.inventory).map(([field,v]) => [field,new Set(v)]));
  const metadata = {format:'bo3-historical-map-metadata-v1',leagues:ids,...input.metadata};
  const source = reviewHistoricalBo3([metadata],inventory,{});
  const grids = new Map(input.grids.map(g => [g.leagueId,g.grid]));
  const protectedMaps = new Set([...input.metadata.rows.map(r => r.match_id),
    ...input.grids.flatMap(g => g.grid.infos.flatMap(s => s.maps)),
    ...input.grids.flatMap(g => g.grid.nodes.flatMap(n => n.maps))]);
  const targetLeagues = new Set(ids);
  const rosters = Object.groupBy(input.accounts.rows, p => p.match_id);
  const historySlots = Object.groupBy(input.priorSlots.rows, p => p.match_id);
  const prior = Object.groupBy(input.priorHistory.flatMap(batch => batch.rows), r => r.account);
  const accountsUsed = new Set(), witnesses = new Set();
  const editions = source.editions.map(e => {
    const grid = grids.get(e.leagueId);
    assert(!e.candidateCount || grid, 'Missing native grid for potential BO3');
    const targets = [];
    for (const id of e.candidateSeriesIds) {
      const maps = input.metadata.rows.filter(m => m.series_id === id && String(m.leagueid) === e.leagueId)
        .sort((a,b) => Number(a.start_time) - Number(b.start_time));
      const binding = bindSeries(maps.map(m => m.match_id),grid);
      if (binding.issues.length || binding.nativeMaps.some(m => inventory.mapIds.has(m))) continue;
      const first = maps[0], start = Number(first.start_time);
      assert(maps.every((m,i) => i === 0 || Number(m.start_time) >= Number(maps[i-1].start_time) + maps[i-1].duration),
        'Overlapping map times in a source-bound series');
      const accounts = lineup(rosters[first.match_id] ?? []);
      const counts = accounts?.map(account => {
        accountsUsed.add(account);
        const matches = new Set((prior[account] ?? []).filter(row =>
          historyWitness(row,{account,start},protectedMaps,targetLeagues,historySlots[row.match_id] ?? []))
          .map(row => row.match_id));
        for (const map of matches) witnesses.add(map);
        return matches.size;
      });
      targets.push({seriesId:id, firstMapId:first.match_id, startedAt:new Date(start*1000).toISOString(),
        fullRoster:accounts !== null, minimumObservedEarlierMaps:counts ? Math.min(...counts) : null,
        allTenHaveFive:counts?.every(n => n >= 5) ?? false});
    }
    return {leagueId:e.leagueId,name:input.leagues.find(l => l.id === e.leagueId).name,
      openDotaGroups:e.observedBo3, previouslySeen:e.excludedByExposure, openDotaCandidates:e.candidateCount,
      valveBo3NodesWithMaps:grid?.nodes.filter(n => n.type === 2).length ?? null,
      exactCandidates:targets.length, tenWithFive:targets.filter(t => t.allTenHaveFive).length, targets};
  });
  const targets = editions.flatMap(e => e.targets);
  return {format:'bo3-historical-elo-screen-v1',inputSha256,registryObservedAt:input.registryObservedAt,
    registryRevisions:input.registryRevisions,releaseScope:source.releaseScope,editions,
    summary:{metadataMaps:source.maps, exactCandidates:targets.length,
      fullRosters:targets.filter(t => t.fullRoster).length, uniqueAccounts:accountsUsed.size,
      earlierMapWitnesses:witnesses.size, tenWithFive:targets.filter(t => t.allTenHaveFive).length,
      beforeBothLocalWindows:targets.filter(t => input.localEloWindows.every(w => Date.parse(t.startedAt)<Date.parse(w.fromAt))).length},
    localEloWindows:input.localEloWindows, independentSeriesAdmitted:0, registrationAllowed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outputPath, ...extra] = process.argv.slice(2);
  assert(inputPath && outputPath && !extra.length,'Expected evidence file and new output');
  const bytes = await readFile(inputPath);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),inputSha256,'Changed source package');
  const report = review(JSON.parse(bytes));
  await writeFile(outputPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report.summary));
}
