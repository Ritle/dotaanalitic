import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {historyWitness, lineup, review as reviewTargets} from './review-earlier-bo3-history.mjs';
import {eligibleGroups, screenRoster} from './review-bo3-dpc-history.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {sha} from './research-inputs.mjs';

const [archive, output] = process.argv.slice(2);
assert(archive && output);
const sources = {};
async function load(label, path, digest) {
  const body = await readFile(path);
  sources[label] = sha(body);
  if (digest) assert.equal(sources[label], digest, label);
  return JSON.parse(body);
}
const targets = await load('targets', archive+'/s3-09-bo3-earlier-elo-input.json',
  '1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925');
const dpc = await load('dpc', archive+'/s3-09-bo3-dpc-history-input.json',
  '2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8');
const schedule = await load('schedule', 'docs/evidence/s3-09-bo3-2023-schedule.json');
const scheduleSource = await load('scheduleSource', archive+'/s3-09-bo3-2023-schedule-input.json');
const registry = await load('registry', '.tools/bo3-identity-1452.json');
const catalogue = await load('catalogue', archive+'/dota-team-player-catalogue-20261203-r1-readback.json');
const stratz = await load('stratz', 'docs/evidence/s3-09-bo3-2023-stratz-pro-names.json');
const exposure = await load('exposure', '.tools/pc1-bo3-admission-exposure-r1.json');
const {owners} = verifiedLinks(registry);
const accounts = stratz.accounts.map(row => {
  const same = catalogue.players.find(p => p.accountId === row.steam32);
  const sameName = catalogue.players.filter(p => p.accountId !== row.steam32 &&
    p.observations.some(o => [o.nickname,...o.aliases].some(n => n?.toLowerCase() === row.proName.toLowerCase())));
  return {...row, playerId: owners.get(row.steam32) ?? null,
    presentInCatalogue: Boolean(same), otherAccountsWithSameName: sameName.map(p => p.accountId)};
});
const pri = new Set(['40547474','60943014','112531417']);
const reviewOwners = new Map(owners);
for (const player of accounts) {
  if (!reviewOwners.has(player.steam32)) reviewOwners.set(player.steam32, 'review:'+player.steam32);
}
const grid = targets.grids.flatMap(g => [...g.grid.infos,...g.grid.nodes]);
const protectedIds = {maps:new Set([...targets.inventory.mapIds,...scheduleSource.registry.inventory.mapIds,
  ...grid.flatMap(n=>n.maps),...targets.metadata.rows.map(m=>m.match_id)]),
series:new Set([...targets.inventory.openDotaSeriesIds,...scheduleSource.registry.inventory.openDotaSeriesIds,
  ...grid.map(n=>n.seriesId),...targets.metadata.rows.map(m=>m.series_id)])};
const dpcRows = receipt => {
  assert.equal(sha(receipt.body), receipt.sha256);
  return JSON.parse(receipt.body).rows;
};
const leagues = new Set(dpcRows(dpc.catalogue).filter(l=>['professional','premium'].includes(l.tier)).map(l=>l.leagueid));
const dpcMaps = dpc.batches.flatMap(dpcRows);
const {accepted} = eligibleGroups(dpcMaps,protectedIds,leagues,reviewOwners);
const background = Object.groupBy(targets.priorHistory.flatMap(batch=>batch.rows), r=>r.account);
const historySlots = Object.groupBy(targets.priorSlots.rows, r=>r.match_id);
const targetSlots = Object.groupBy(targets.accounts.rows, r=>r.match_id);
const targetLeagues = new Set(targets.leagues.map(l=>l.id));
const targetIndex = new Map(reviewTargets(targets).editions.flatMap(e=>e.targets.map(t=>[t.seriesId,t])));
const exposed = await frozenExposures();
for (const [kind, ids] of Object.entries(exposure.inventory)) for (const id of ids) exposed[kind].add(id);
const seriesMaps = Object.groupBy(targets.metadata.rows, r=>r.series_id);
const meetings = [];
for (const edition of schedule.editions) for (const m of edition.meetings) {
  if (m.status !== 'matched_candidate') continue;
  const seriesId = m.parallelBinding?.seriesId ?? m.candidates[0];
  if (exposed.openDotaSeriesIds.has(seriesId) || exposed.pandaScoreMeetingIds.has(m.meetingId) ||
      seriesMaps[seriesId].some(r=>exposed.mapIds.has(r.match_id))) continue;
  const target = targetIndex.get(seriesId);
  const ten = lineup(targetSlots[target.firstMapId]);
  if (!ten.some(id=>pri.has(id) && !owners.has(id))) continue;
  const start = Date.parse(target.startedAt)/1000;
  const coverage = screenRoster(ten,start,accepted,reviewOwners);
  const earlierWitnessCount = account => new Set((background[account] ?? []).filter(r=>
    historyWitness(r,{account,start},protectedIds.maps,targetLeagues,historySlots[r.match_id] ?? [])
    && !protectedIds.series.has(r.series_id)).map(r=>r.match_id)).size;
  const witnesses = ten.map(account=>({account,maps:earlierWitnessCount(account)}));
  meetings.push({tournament:edition.name, meetingId:m.meetingId, seriesId, cutoff:target.startedAt,
    allTenHaveFiveDpcNumeric:coverage.fiveNumeric, allTenHaveFiveDpcVerified:coverage.fiveVerified,
    minimumEarlierWitnesses:Math.min(...witnesses.map(r=>r.maps)),
    shortEarlierWitnesses:witnesses.filter(r=>r.maps<5),
    players:ten.filter(id=>pri.has(id)).map(account=>({account,earlierWitnesses:earlierWitnessCount(account),
      dpc:coverage.shortHistory.find(r=>r.account===account) ?? {numericAtLeast:5,verifiedAtLeast:5}}))});
}
assert.equal(meetings.length,7);
await writeFile(output,JSON.stringify({format:'bo3-2023-steam32-history-review-v1',sources,
  registryRevision:registry.revision, accounts, meetings, independentlyAdmitted:0},null,2)+'\n',{flag:'wx'});
