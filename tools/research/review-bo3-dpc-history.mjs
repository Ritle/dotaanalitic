import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {lineup,review as reviewTargets} from './review-earlier-bo3-history.mjs';

const hashes = {
  dpcHistory:'2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8',
  identities:'7de4a909312d78347df204694ae66b2d7cd4e112a8bb362fa321373488d89d1b',
  targets:'1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925',
  schedule:'d53db176be9e077cbbd202aba1837184832d4f6c826699165ae56e0c916fb9df',
  scheduleInput:'f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b'
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const validId = id => typeof id === 'string' && /^[1-9]\d*$/.test(id);
function readRows(receipt) {
  assert.equal(sha(receipt.body),receipt.sha256);
  const data = JSON.parse(receipt.body);
  assert.equal(data.err,null);
  assert.equal(data.rowCount,data.rows.length);
  return data.rows;
}

export function eligibleGroups(maps,protectedIds,eligibleLeagues,identity) {
  assert.equal(new Set(maps.map(m => m.match_id)).size,maps.length,'Duplicate history map');
  const accepted = [], rejected = [];
  for (const [series,group] of Object.entries(Object.groupBy(maps,m => m.series_id))) {
    const reasons = new Set(), accounts = [];
    const first = group[0];
    if (!validId(series)) reasons.add('missing_series');
    if (protectedIds.series.has(series) || group.some(m => protectedIds.maps.has(m.match_id))) reasons.add('protected');
    const teams = m => [m.radiant_team_id,m.dire_team_id].sort((a,b) => a-b).join(',');
    for (const m of group) {
      if (!validId(m.match_id) || !eligibleLeagues.has(m.leagueid) || m.leagueid !== first.leagueid) reasons.add('invalid_map_scope');
      if (!Number.isSafeInteger(m.start_time) || m.start_time<=0 || !Number.isSafeInteger(m.duration) || m.duration<=0) reasons.add('invalid_interval');
      if (![m.radiant_team_id,m.dire_team_id].every(t => Number.isSafeInteger(t) && t>0) ||
          m.radiant_team_id === m.dire_team_id || teams(m)!==teams(first)) reasons.add('invalid_opponents');
      const ten = lineup(m.slots ?? []);
      if (!ten || ten.some(a => BigInt(a)>=4294967295n)) reasons.add('invalid_slots');
      else accounts.push(ten);
    }
    const ordered = [...group].sort((a,b) => a.start_time-b.start_time);
    if (ordered.some((m,i) => i>0 && m.start_time < ordered[i-1].start_time+ordered[i-1].duration)) {
      reasons.add('overlapping_maps');
    }
    if (reasons.size) {
      rejected.push({series,reasons:[...reasons].sort(),maps:group.length});
      continue;
    }
    const verified = accounts.every(ten => ten.every(a => identity.has(a)) && new Set(ten.map(a => identity.get(a))).size === 10);
    accepted.push({series,completedAt:Math.max(...group.map(m => m.start_time+m.duration)),accounts,verified});
  }
  return {accepted,rejected};
}

export function screenRoster(accounts,start,groups,identity) {
  assert(accounts.length===10 && new Set(accounts).size===10);
  const counts = new Map(accounts.map(a => [a,{account:a,numeric:0,verified:0}]));
  for (const g of groups) {
    if (g.completedAt>=start) continue;
    for (const ten of g.accounts) for (const a of ten) {
      const c = counts.get(a);
      if (!c) continue;
      c.numeric++;
      if (g.verified) c.verified++;
    }
  }
  const short = [...counts.values()].filter(c => c.verified<5);
  return {fiveNumeric:[...counts.values()].every(c => c.numeric>=5),
    fiveVerified:short.length===0 && accounts.every(a => identity.has(a)) && new Set(accounts.map(a => identity.get(a))).size===10,
    unresolvedTargetAccounts:accounts.filter(a => !identity.has(a)),shortHistory:short};
}

export function review(history,ids,targets,schedule,scheduleInput) {
  const leagues = readRows(history.catalogue);
  const eligibleLeagues = new Set(leagues.filter(l => ['professional','premium'].includes(l.tier)).map(l => l.leagueid));
  assert.equal(eligibleLeagues.size,36);
  const maps = history.batches.flatMap(r => {
    const rows = readRows(r);
    assert(rows.length && rows.every(m => m.total===rows.length),'Incomplete register');
    return rows;
  });
  const claimedIds = new Set();
  const identity = new Map();
  for (const row of ids.identities) {
    assert(!claimedIds.has(row.account));
    claimedIds.add(row.account);
    if (row.status==='verified') {
      assert(row.playerId && row.observationIds.length);
      identity.set(row.account,row.playerId);
    }
  }
  const native = targets.grids.flatMap(g => [...g.grid.infos,...g.grid.nodes]);
  const protectedIds = {maps:new Set([...targets.inventory.mapIds,...scheduleInput.registry.inventory.mapIds,
    ...native.flatMap(n => n.maps),...targets.metadata.rows.map(m => m.match_id)]),
    series:new Set([...targets.inventory.openDotaSeriesIds,...scheduleInput.registry.inventory.openDotaSeriesIds,
      ...native.map(n => n.seriesId),...targets.metadata.rows.map(m => m.series_id)])};
  assert(targets.leagues.every(l => !eligibleLeagues.has(Number(l.id))));
  const {accepted,rejected} = eligibleGroups(maps,protectedIds,eligibleLeagues,identity);
  const firstMaps = new Map(reviewTargets(targets).editions.flatMap(e => e.targets.map(t => [t.seriesId,t])));
  const rosters = Object.groupBy(targets.accounts.rows,r => r.match_id);
  const editions = schedule.editions.map(e => {
    const meetings = e.meetings.filter(m => m.status==='matched_candidate').map(m => {
      const seriesId = m.parallelBinding?.seriesId ?? m.candidates[0];
      const t = firstMaps.get(seriesId), accounts = lineup(rosters[t.firstMapId]);
      return {meetingId:m.meetingId,seriesId,...screenRoster(accounts,Date.parse(t.startedAt)/1000,accepted,identity)};
    });
    return {name:e.name,denominator:e.denominator,matched:meetings.length,
      numeric:meetings.filter(r => r.fiveNumeric).length,verified:meetings.filter(r => r.fiveVerified).length,meetings};
  });
  return {format:'bo3-dpc-history-coverage-v1',hashes,identityObservedAt:ids.observedAt,canonicalHistory:ids.canonicalHistory,
    summary:{leagues:leagues.length,maps:maps.length,acceptedMaps:accepted.reduce((n,g) => n+g.accounts.length,0),
      verifiedMaps:accepted.filter(g => g.verified).reduce((n,g) => n+g.accounts.length,0),
      matched:schedule.summary.matched,denominator:schedule.summary.denominator,minimum:schedule.summary.minimumForCoverage,
      numeric:editions.reduce((n,e) => n+e.numeric,0),verified:editions.reduce((n,e) => n+e.verified,0)},
    rejected,editions,featuresComputed:0,seriesScored:0};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir,output,...extra] = process.argv.slice(2);
  assert(dir && output && !extra.length,'Expected input directory and new output file');
  const pinned = async (path,digest) => {
    const data = await readFile(path);
    assert.equal(sha(data),digest,'Changed evidence: '+path);
    return JSON.parse(data);
  };
  const report = review(await pinned(dir+'/s3-09-bo3-dpc-history-input.json',hashes.dpcHistory),
    await pinned(dir+'/s3-09-bo3-dpc-identities.json',hashes.identities),
    await pinned(dir+'/s3-09-bo3-earlier-elo-input.json',hashes.targets),
    await pinned('docs/evidence/s3-09-bo3-2023-schedule.json',hashes.schedule),
    await pinned(dir+'/s3-09-bo3-2023-schedule-input.json',hashes.scheduleInput));
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.summary);
}
