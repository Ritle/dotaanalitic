import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {loadEditionHistory, screenCanonicalMeeting, verifiedLinks} from './canonical-opening-history.mjs';
import {reports} from './opening-history-reports.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {arlington, dubai, epic, malaysia, riyadh, singapore, stockholm, ti2022} from './tournament-opening-history.mjs';

const [output, mode, ...extra] = process.argv.slice(2);
assert(output && (!mode || mode === 'series') && !extra.length, 'expected a new output file, optionally followed by series');
const coverage = await pinned('docs/evidence/s3-09-canonical-opening-history.json',
  '39a09f03d8fd09e9ef76a858ec219243f84f86a5f914144ac92a85ee157e1712');
const panel = await pinned('.tools/s309-bo3-independent-capacity-20261207-r1.json',
  '7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110');
const links = verifiedLinks(await pinned('.tools/bo3-identity-1452.json', coverage.registrySha256));
const frozen = await frozenExposures();
assert.equal(sha(JSON.stringify(Object.fromEntries(Object.entries(frozen).map(([k,v]) => [k,[...v].sort()])))), coverage.unionSha);
const excluded = {maps:new Set(frozen.mapIds), series:new Set(frozen.openDotaSeriesIds)};
const scopes = [epic,singapore,stockholm,ti2022,arlington,dubai,malaysia,riyadh];
const targetLeagues = new Set(scopes.map(s => s.league));
for (const edition of panel.historical.filter(e => targetLeagues.has(e.editionId))) {
  for (const row of edition.rows) {
    if (row.seriesId) excluded.series.add(row.seriesId);
    for (const id of row.mapIds) excluded.maps.add(id);
  }
}

const maps = new Map(), meetings = [], sets = new Map(), series = new Map();
for (const [league, name, digest] of reports) {
  const scope = scopes.find(s => s.league === league);
  const fixed = coverage.editions.find(e => e.name === name);
  const {report, groups, receipts} = await loadEditionHistory(name, scope, digest, links, excluded);
  assert.deepEqual(receipts, fixed.receipts);
  for (const meeting of report.meetings) {
    const opening = screenCanonicalMeeting(meeting, groups, links.owners, links.byPlayer);
    assert.equal(opening.qualified, fixed.qualifiedMeetingIds.includes(meeting.meetingId));
    const ids = [];
    if (opening.qualified) {
      for (const group of groups) {
        if (group.completedAt >= meeting.start) continue;
        const first = group.maps[0];
        const context = {winsRequired:first.series_type+1, mapIds:group.maps.toSorted((a,b) => a.start_time-b.start_time).map(m => m.match_id)};
        if (series.has(first.series_id)) assert.deepEqual(series.get(first.series_id),context);
        else series.set(first.series_id,context);
        for (const m of group.maps) {
          assert(!targetLeagues.has(String(m.leagueid)) && !excluded.maps.has(m.match_id) && !excluded.series.has(m.series_id));
          assert.equal(m.has_result, true);
          assert(!Object.hasOwn(m, 'radiant_win'));
          const slots = m.slots.toSorted((a,b) => a.player_slot-b.player_slot);
          const accounts = slots.map(s => s.account_id);
          const identities = accounts.map(account => links.owners.get(account) ?? '-'+account);
          // A single human on two slots cannot enter the rating timeline.
          if (new Set(identities).size !== 10) continue;
          const map = {seriesId:m.series_id, leagueId:String(m.leagueid), start:m.start_time,
            end:m.start_time+m.duration, seriesEnd:group.completedAt, radiant:String(m.radiant_team_id),
            dire:String(m.dire_team_id), accounts};
          if (maps.has(m.match_id)) assert.deepEqual(map, maps.get(m.match_id));
          else maps.set(m.match_id, map);
          ids.push(m.match_id);
        }
      }
    }
    ids.sort();
    assert.equal(new Set(ids).size, ids.length);
    const setSha = sha(JSON.stringify(ids));
    if (opening.qualified) sets.set(setSha, ids);
    meetings.push({edition:name, meetingId:meeting.meetingId, seriesId:meeting.seriesId, openingMap:meeting.mapId,
      cutoff:meeting.start, radiant:meeting.radiant, dire:meeting.dire, historyQualified:opening.qualified,
      players:meeting.members.map((p,i) => ({slot:p.slot, account:p.account, player:opening.members[i].playerId,
        historicalMaps:opening.members[i].maps})), backgroundSetSha256:opening.qualified ? setSha : null});
  }
}
assert.equal(new Set(meetings.map(m => m.meetingId)).size, coverage.screened);
assert.equal(meetings.filter(m => m.historyQualified).length, coverage.qualified);
const prior = await pinned('.tools/s309-bo3-player-history-comparison-r2.json',
  'b27e7d6fef5ec5318059a59c5a620933c41c1d151e939483fcb533369d4176e4');
const inventories = [];
for (const name of ['original','expanded','premier']) {
  const [file,digest] = prior.sources[name];
  const bytes = await readFile(file);
  assert.equal(sha(bytes),digest);
  const data = JSON.parse(file.endsWith('.gz') ? gunzipSync(bytes) : bytes);
  const ids = new Set(data.source.candidates.map(c => c.matchId));
  inventories.push({file, sha256:digest, maps:ids.size, matchingIds:[...maps.keys()].filter(id => ids.has(id)).sort()});
}
const result = {format:'bo3-opening-elo-input-inventory-v1', registrySha256:coverage.registrySha256,
  unionSha:coverage.unionSha, independentEvaluationPerformed:false, inventories,
  backgroundMaps:Object.fromEntries(maps), backgroundSets:Object.fromEntries(sets), meetings};
const contents = mode === 'series' ? {manifestSha:sha(JSON.stringify(result)+'\n'), series:Object.fromEntries(series)} : result;
const bytes = JSON.stringify(contents)+'\n';
await writeFile(output,bytes,{flag:'wx'});
console.log({screened:meetings.length, qualified:coverage.qualified, backgroundMaps:maps.size,
  overlaps:inventories.map(i => i.matchingIds.length), sha256:sha(bytes)});
