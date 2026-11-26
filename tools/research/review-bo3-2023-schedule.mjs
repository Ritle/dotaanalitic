import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {review as reviewHistory} from './review-earlier-bo3-history.mjs';

const inputDigests = {history:'1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925',
  schedule:'f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b'};
const normalize = name => (name ?? '').trim().toLowerCase().replace(/\s+/gu,'');
const pairKey = ids => [...ids].sort().join(',');
const distinct = values => new Set(values).size === values.length;

function nativeOpponents(maps, byMap) {
  let reference;
  for (const map of maps) {
    const row = byMap.get(map.match_id);
    if (!row || String(row.leagueid) !== String(map.leagueid)) return null;
    const teams = [[row.radiant_team_id,row.radiant_name],[row.dire_team_id,row.dire_name]]
      .map(([id,name]) => ({id,name:normalize(name)})).sort((a,b) => String(a.id).localeCompare(String(b.id)));
    if (teams.some(t => typeof t.id !== 'string' || !/^[1-9]\d*$/.test(t.id) || !t.name) || !distinct(teams.map(t => t.id))) return null;
    if (reference && !teams.every((t,i) => t.id === reference[i].id && t.name === reference[i].name)) return null;
    reference = teams;
  }
  return reference ?? null;
}

// For two simultaneous fixtures, require a bijection supported by both opponent lists.
// This resolves fixture membership only. It never creates a team identity or roster link.
export function resolveParallelPair(fixtures, groups) {
  if (fixtures.length !== 2 || groups.length !== 2 || !distinct(groups.map(g => g.id)) || groups.some(g => !g.teams || g.teams.length !== 2)) return null;
  const [a,b] = fixtures;
  if (a.id === b.id) return null;
  if (a.stage !== b.stage || !(Date.parse(a.beginAt) < Date.parse(b.endAt) &&
    Date.parse(b.beginAt) < Date.parse(a.endAt))) return null;
  const providerTeams = fixtures.flatMap(m => m.opponents);
  const nativeTeams = groups.flatMap(g => g.teams);
  if (fixtures.some(m => m.opponents.length !== 2) || providerTeams.some(t => !Number.isSafeInteger(t.id) || t.id <= 0) ||
    !distinct(providerTeams.map(t => t.id)) || !distinct(nativeTeams.map(t => t.id))) return null;
  const names = providerTeams.map(t => normalize(t.name)), nativeNames = nativeTeams.map(t => t.name);
  if (names.includes('') || nativeNames.includes('') || !distinct(names) || !distinct(nativeNames)) return null;
  const matches = fixtures.map(m => groups.map(g =>
    m.opponents.filter(o => g.teams.some(t => t.name === normalize(o.name))).length));
  const orders = [[0,1],[1,0]].filter(order => order.every((g,i) => matches[i][g] >= 1 && matches[i][1-g] === 0)
    && order.some((g,i) => matches[i][g] === 2));
  if (orders.length !== 1) return null;
  return orders[0].map((g,i) => ({meetingId:String(fixtures[i].id),seriesId:groups[g].id,
    matchingOpponentNames:matches[i][g],nativeTeams:groups[g].teams.map(t => t.id)}));
}

export function parallelBindings(report, meetings, mapGroups, byMap) {
  const accepted = new Map();
  const pairs = new Map();
  for (const row of report.meetings.filter(r => r.candidates.length === 2 && r.status === 'time_unresolved')) {
    const key = pairKey(row.candidates);
    const group = pairs.get(key) ?? [];
    group.push(row);
    pairs.set(key,group);
  }
  for (const rows of pairs.values()) {
    if (rows.length !== 2) continue;
    const ids = rows[0].candidates;
    if (report.meetings.some(r => !rows.includes(r) && r.candidates.some(id => ids.includes(id)))) continue;
    const fixtures = rows.map(r => meetings.find(m => String(m.id) === r.meetingId));
    if (meetings.some(m => !fixtures.includes(m) && m.stage === fixtures[0].stage && m.status === 'finished' &&
      fixtures.every(f => Date.parse(f.beginAt) < Date.parse(m.endAt) && Date.parse(m.beginAt) < Date.parse(f.endAt)))) continue;
    const groups = ids.map(id => ({id,teams:nativeOpponents(mapGroups[id],byMap)}));
    for (const binding of resolveParallelPair(fixtures,groups) ?? []) accepted.set(binding.meetingId,binding);
  }
  return accepted;
}

export function reconcile(history, schedule, policy) {
  const frozen = reviewHistory(history);
  const inventory = Object.fromEntries(Object.keys(history.inventory).map(k => [k,
    [...new Set([...history.inventory[k],...schedule.registry.inventory[k]])]]));
  const byMap = new Map(schedule.teams.rows.map(r => [r.match_id,r]));
  assert.equal(byMap.size,schedule.teams.rows.length,'Duplicate team metadata');
  const editions = [];
  const scheduledIds = new Set();
  assert.deepEqual(schedule.editions.map(e => e.leagueId).sort(),frozen.editions.filter(e => e.exactCandidates).map(e => e.leagueId).sort());
  for (const {leagueId,catalogue,meetings} of schedule.editions) {
    assert.equal(meetings.total,meetings.rows.length,'Incomplete edition schedule');
    const stageIds = catalogue.stages.map(s => s.id);
    assert(distinct(stageIds),'Repeated edition stage');
    const excludedStage = leagueId === '15475' ? 10836 : null;
    if (excludedStage) assert(catalogue.stages.some(s => s.id === excludedStage && s.name === 'Qualifier'));
    for (const m of meetings.rows) {
      assert(!scheduledIds.has(m.id) && stageIds.includes(m.stage),'Repeated meeting or unknown stage');
      scheduledIds.add(m.id);
      if (m.status === 'canceled') assert(m.games.every(g => g.status === 'not_started'),'Canceled meeting with played games');
      else assert.equal(m.status,'finished','Incomplete historical schedule');
    }
    const stages = catalogue.stages.filter(s => s.id !== excludedStage);
    const rows = meetings.rows.filter(m => m.stage !== excludedStage);
    const base = frozen.editions.find(e => e.leagueId === leagueId);
    const ids = new Set(base.targets.filter(t => t.fullRoster && t.allTenHaveFive).map(t => t.seriesId));
    const edition = String(catalogue.id);
    const report = reviewEdition({name:base.name,leagueId,edition,stages:{total:stages.length,rows:stages},meetings:{total:rows.length,rows}},
      {leagueId,edition,stages:stages.map(s => s.id)},history.metadata.rows,{leagueId,candidateSeriesIds:[...ids]},inventory);
    assert(report.stages.every(s => s.unfinishedOrLate === 0),'BO3 without verified completion interval');
    const mapGroups = Object.groupBy(history.metadata.rows.filter(m => String(m.leagueid) === leagueId),m => m.series_id);
    const bindings = parallelBindings(report,rows,mapGroups,byMap);
    const reviewed = report.meetings.map(row => {
      const binding = bindings.get(row.meetingId);
      if (!binding) return {...row,status:row.status === 'requires_identity_evidence' ? 'matched_candidate' : row.status};
      const id = binding.seriesId;
      const seen = inventory.pandaScoreMeetingIds.includes(row.meetingId) || inventory.openDotaSeriesIds.includes(id) ||
        mapGroups[id].some(m => inventory.mapIds.includes(m.match_id));
      return {...row,parallelBinding:binding,status:seen ? 'previously_seen' : ids.has(id) ? 'matched_candidate' : 'outside_frozen_candidates'};
    });
    const keptIds = reviewed.filter(m => m.status === 'matched_candidate').map(m => m.parallelBinding?.seriesId ?? m.candidates[0]);
    assert(distinct(keptIds),'A candidate was matched twice');
    editions.push({name:base.name,leagueId,edition,listed:meetings.total,excludedQualifier:meetings.total-rows.length,
      tiers:[...new Set(stages.map(s => s.tier))],stages:report.stages,denominator:report.finishedBo3,
      seenPandaScoreIds:report.seenMeetingIds,initialCandidates:ids.size,matched:keptIds.length,
      unmatchedCandidateIds:[...ids].filter(id => !keptIds.includes(id)),meetings:reviewed});
  }
  const matched = editions.reduce((s,e) => s+e.matched,0), denominator = editions.reduce((s,e) => s+e.denominator,0);
  const contributingEditions = editions.filter(e => e.matched > 0).length;
  const minimumForCoverage = Math.ceil(denominator*policy.minimumCoverage);
  return {format:'bo3-2023-schedule-review-v1',inputDigests,registryObservedAt:schedule.registry.observedAt,
    registryRevisions:schedule.registry.revisions,editions,summary:{matched,denominator,coverage:matched/denominator,
      minimumForCoverage,contributingEditions,meetsScreeningVolume:matched >= policy.minimumSeriesPerFormat &&
      contributingEditions >= policy.minimumEventsPerFormat && matched >= minimumForCoverage},
    independentSeriesAdmitted:0, registrationAllowed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [historyPath,schedulePath,output,...extra] = process.argv.slice(2);
  assert(historyPath && schedulePath && output && !extra.length,'Expected two evidence files and a new output path');
  async function pinned(path,digest) {
    const bytes = await readFile(path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),digest,'Changed evidence package');
    return JSON.parse(bytes);
  }
  const policy = await pinned(new URL('./series-validation-policy.json',import.meta.url),
    '2c3e6dbabac4301329c022af637050d3dff1ada81a662ce41dc4272d1a57edaa');
  const report = reconcile(await pinned(historyPath,inputDigests.history),await pinned(schedulePath,inputDigests.schedule),policy.evaluation);
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report.summary));
}
