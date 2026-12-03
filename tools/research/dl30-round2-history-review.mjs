import assert from 'node:assert/strict';
import {pinned} from './bo3-premier-details.mjs';

const sources = {
  previous:['.tools/dl30-round2-input-audit-r1.json','eddfce3210c08de52ddebba2608d798c6ee8413f0421dbe12c2a63794ff168ed'],
  coverage:['.tools/dl30-local-history-after-replay.json','b12f2a6a8bce2cc9e24c6d629f40bdb834151abc35f58b51fc4fdf4aa1382ecb'],
  imports:['.tools/s309-dl30-history-enrichment-r1.json','8fd217d7c61fcbbb1580f451b39c2c7d8f2f27540341e7ca8da52c29f2668b00'],
  localTests:['.tools/dl30-round2-local-test-ids-r1.json','75135c07783a7bd883a0aaf478f47fd98fe93ca2cc9fe8c5439cd752fb972227'],
  originalMapTest:['.tools/v1-historical-freeze-20261106/bundle/evaluation/report.json','bef9a6915c960cef621d028327aef19d1e302a48c7cec355373a348d98bc219c'],
  repeatMapTest:['.tools/v1-retest-freeze-20261110/bundle/evaluation/report.json','8227233077617c91335cc2b53c634cbaebe69bd180a0665d4c336809af3ee790'],
  mapRelease:['docs/evidence/s3-01-v1-release-plan.json','a4636dac08d439301c32f6f6d61303b10c5fe6f5f4486e5c1d71f67f84a0cbef'],
  seriesTest:['tools/research/bo3-historical-v2-policy.json','9a02b94044efb99da922f613c6302bd126f680aed012f186343da597c103c67d'],
  target:['tools/research/dl30-parallel-timing-plan.json','5b0e81e8b5aa824f476fe7532de0698f3f3e52018f8408c95b62376fc3cb8e8e']
};
const grids = {
  '19944':['.tools/h3-gqueue-brackets/19944.json','700d9bcfd4c90389522ad4d5b8974815af1456a7222392d1e1be7e73a93dc4b3'],
  '20176':['.tools/dl30-round2-valve-20176-r1.json','0e840ae3dde0058ec36a527daab8cb5bd137ae665838a235804a1726d23f15a4'],
  '20208':['.tools/blast-ix-readiness-valve.json','063ae738f3f76cdd882f62c2eeab97f86c070692ddb3c9471c2fc2b416745b85'],
  '20359':['.tools/h2-membership-valve-20261123/20359.json','d4b67c7ea41d9edc6d3165035479a583e6faf951c13c9511e2d42b7dcff2f4e2'],
  '20486':['.tools/bo3-valve-20486.json','89c1097ff0271c08a870148dbbded63e623174ef943192f83135c2276a92a90f']
};

export function previouslyExposedMaps(history,exposed,reserved) {
  const reservedMaps = new Set(reserved.excludedIds);
  const reservedSeries = new Set(reserved.excludedSeries);
  const usable = new Map();
  for (const row of exposed.audit.rows) {
    const key = 'opendota:' + row.providerSeriesId;
    if (!row.previouslyExposed || row.independence !== 'exposed' || reservedSeries.has(key) ||
        row.mapIds.some(id=>reservedMaps.has(id))) continue;
    for (const id of row.mapIds) usable.set(id,key);
  }
  return history.maps.filter(m=>usable.get(m.matchId)===m.seriesKey);
}

export function exclusion(map,league,siblings,guard) {
  if (guard.leagues.has(league)) return 'protected_edition';
  if (guard.series.has(map.seriesKey)) return 'protected_series';
  if (siblings.some(id=>guard.ids.has(id))) return 'protected_series_member';
  return null;
}

export function checkValveMembership(grid,map,meta,localSeries) {
  assert.equal(String(grid.info.league_id),meta.leagueId);
  const rows = grid.series_infos.filter(r=>r.match_ids?.map(String).includes(map.matchId));
  assert.equal(rows.length,1,'ambiguous or missing Valve membership');
  const [record] = rows;
  assert.equal('opendota:'+record.series_id,map.seriesKey);
  assert.deepEqual([record.team_id_1,record.team_id_2].map(String).sort(),
    [meta.radiantProviderTeamId,meta.direProviderTeamId].sort());
  const siblings = record.match_ids.map(String).sort();
  assert.deepEqual(siblings,localSeries.toSorted(),'Valve and local series membership differ');
  return siblings;
}

export async function reviewAdditionalHistory({history,inventory,baseMaps,exposed,reserved}) {
  const [previous,coverage,imports,localTests,first,repeat,release,policy,target] =
    await Promise.all(Object.values(sources).map(pin=>pinned(...pin)));
  const valve = new Map(await Promise.all(Object.entries(grids).map(async ([id,pin])=>[id,await pinned(...pin)])));
  const archivedTests = [...first.ledger,...repeat.ledger];
  const guard = {
    ids:new Set([...reserved.excludedIds,...archivedTests.map(r=>r.matchId),...localTests.rows.map(r=>r.mapId)]),
    series:new Set([...reserved.excludedSeries,...archivedTests.map(r=>r.seriesKey),
      ...localTests.rows.filter(r=>r.seriesId).map(r=>'opendota:'+r.seriesId)]),
    leagues:new Set([...policy.primaryEditions,...release.request.events.map(e=>e.leagueId),target.leagueId])
  };
  const metadata = new Map(inventory.metadata.map(m=>[m.matchId,m]));
  const aliases = new Map(inventory.source.aliases.filter(a=>a.provider==='opendota').map(a=>[a.seriesId,'opendota:'+a.providerSeriesId]));
  const siblings = Map.groupBy(inventory.source.candidates,m=>aliases.get(m.seriesId));
  const rawIds = key => siblings.get(key).map(m=>m.matchId);
  const protectedReason = m => exclusion(m,metadata.get(m.matchId).leagueId,rawIds(m.seriesKey),guard);
  const maps = baseMaps.filter(m=>!protectedReason(m));
  const removed = baseMaps.filter(protectedReason).map(m=>({mapId:m.matchId,series:m.seriesKey,reason:protectedReason(m)}));
  const oldIds = new Set(baseMaps.map(m=>m.matchId));
  const gaps = previous.rows.flatMap(r=>(r.revised??r.first).players.filter(p=>p.maps<previous.minimumMaps));
  const earlier = coverage.teams.flatMap(t=>t.players);
  const leads = new Map();
  for (const gap of gaps) {
    const [account] = earlier.filter(p=>p.accountId===gap.accountId);
    assert(account,'no earlier account review');
    for (const id of account.eligibleMapIds.filter(id=>!oldIds.has(id))) {
      if (!leads.has(id)) leads.set(id,[]);
      leads.get(id).push(gap.accountId);
    }
  }
  const decisions = [];
  for (const [id,accounts] of [...leads].sort(([a],[b])=>a.localeCompare(b))) {
    const map = history.maps.find(m=>m.matchId===id);
    assert(map?.isPro && BigInt(map.completedAtUs)<BigInt(history.snapshotAtUs));
    const players = new Set([...map.teamA,...map.teamB].map(p=>p.accountId));
    assert.equal(players.size,10);
    assert(accounts.every(account=>players.has(account)),'selected account missing from map');
    const meta = metadata.get(id);
    const members = checkValveMembership(valve.get(meta.leagueId),map,meta,rawIds(map.seriesKey));
    const receipt = imports.newMaps.find(r=>r.mapId===id);
    // Both witnesses predate the first paired schedule. Today's Valve lookup
    // can corroborate an existing series but cannot backdate a new map fact.
    const imported = receipt?.status==='accepted' && receipt.leagueId===meta.leagueId &&
      'opendota:'+receipt.seriesId===map.seriesKey && receipt.sourceSha256===map.payloadSha256 &&
      Date.parse(imports.checkedAt)<Date.parse(previous.rows[0].first.at);
    const reviewed = exposed.audit.rows.some(r=>r.exposedByThisAudit && r.mapIds.includes(id) &&
      'opendota:'+r.providerSeriesId===map.seriesKey && Date.parse(exposed.snapshotAt)<Date.parse(previous.rows[0].first.at));
    assert(imported||reviewed,'missing pre-cutoff exposure evidence');
    const reason = exclusion(map,meta.leagueId,members,guard);
    if (!reason) maps.push(map);
    decisions.push({mapId:id,league:meta.leagueId,series:map.seriesKey,siblings:members,accounts,
      sourceSha256:map.payloadSha256,previousReview:imported?'accepted_import':'corpus_review',reason});
  }
  assert.equal(new Set(maps.map(m=>m.matchId)).size,maps.length);
  assert(maps.every(m=>!protectedReason(m)));
  return {maps,review:{sources,grids,oldMaps:baseMaps.length,removed,decisions,
    protectedLeagues:[...guard.leagues].sort(),localTestRows:localTests.rows.length}};
}
