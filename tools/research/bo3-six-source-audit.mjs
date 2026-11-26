import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {pinned, sha} from './bo3-premier-details.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {query, tiQuery, explorerUrl} from './bo3-six-source-capture.mjs';

const root = 'docs/evidence/s3-09-';
// PandaScore team IDs in the order of this Valve node only. Organizations can change names across editions.
const fixtures = [
  ['1097135',1487775,[1647,1669]], ['1098307',1487813,[135712,137885]],
  ['1099664',1487831,[128439,1651]], ['1100511',1487838,[130768,137885]],
  ['1132142',1638165,[138994,1669]], ['1132773',1638238,[138993,1669]],
];
const hashes = {
  selection:'bd607cd4b7e7377812f413a1e577b4742d0346c8ad6acf6ea9785adb2d9c8e87',
  valve:'b4dbfcfcc82b4b66b12b45afde44e0da6ffed08eb30bf0c1588fcb7eb52341aa',
  corpus:'ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a',
  inventory:'a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1',
  openDota:'857482939c9ca7c5bb5b642ea3c05c3aa51bfd55052f45869c6ef01bd28e4dde',
  panda:'12429945a0f067941ec6c887c4d86cf1d13aa360f42fe37ea3f99579c36589ba',
  details:'c4c34da911cf5953b95dd00fe66a0105750a347ccd422ebf20f7ada6dd0e0c0b',
  tiSearch:'66ccb37b8ada56d55e36b9637b357dddf916f59c06089295ea920a9dc6898ba3',
  stratzLeague:'5715da3909af72d48157622b5ce961d4d7b4adf368b227c862cbaa0ed3bb6946',
  stratzAccounts:'9db257fe85b0e0bc21896e425a2a5ddf640a734dee4bacdb8d9391933df43cfa',
};
const sorted = items => [...items].sort();
const overlaps = (a,b) => a.start_time < b.start_time+b.duration && b.start_time < a.start_time+a.duration;

export function reconcile(node, panda, teamIds, maps) {
  assert(node.bestOf === 3 && node.reasons.every(r => r === 'SOURCE_SCORE_MAP_COUNT_MISMATCH'));
  assert.equal(panda.serieId, {'19696':10590,'19719':10828}[node.leagueId]);
  assert.equal(panda.status,'finished');
  assert(panda.numberOfGames === 3 && panda.forfeit === false);
  assert.deepEqual(sorted(teamIds), sorted(panda.opponents.map(t => t.id)));
  assert.deepEqual(sorted(teamIds), sorted(panda.results.map(r => r.team_id)));
  const score = teamIds.map(id => panda.results.find(r => r.team_id === id).score);
  assert.deepEqual(score, node.score);
  assert(Math.max(...score) === 2 && Math.min(...score) <= 1 && Math.min(...score) >= 0);
  assert.equal(panda.games.length, score[0] + score[1]);
  assert.equal(new Set(maps.map(m => m.match_id)).size, maps.length);
  const winner = m => m.radiant_win ? m.radiant_team_id : m.dire_team_id;
  for (const m of maps) {
    assert(m.leagueid === node.leagueId && (m.series_id === node.providerSeriesId || m.series_id === null));
    assert.equal(m.lobby_type,1);
    assert.equal(typeof m.radiant_win,'boolean');
    assert.deepEqual(sorted([m.radiant_team_id,m.dire_team_id]), sorted(node.teams));
    const vm = node.matches.find(v => v.id === m.match_id);
    assert(vm && vm.winner === winner(m) && vm.duration === m.duration);
    assert(Number.isSafeInteger(m.duration) && m.duration > 0 && Number.isSafeInteger(m.start_time));
  }
  assert.deepEqual(sorted(maps.map(m => m.match_id)), sorted(node.mapIds));
  const counted = [], missing = [], wins = [0,0];
  for (const [i,g] of panda.games.entries()) {
    assert(g.position === i+1 && g.matchId === panda.id && g.status === 'finished' && g.forfeit === false);
    const side = teamIds.indexOf(g.winnerId);
    assert(side >= 0 && Math.max(...wins) < 2);
    wins[side]++;
    const matches = maps.filter(m => m.duration === g.length && winner(m) === node.teams[side] &&
      Math.abs(m.start_time - Date.parse(g.beginAt)/1000) <= 1800);
    assert(matches.length <= 1, 'ambiguous game');
    if (!matches.length) {
      missing.push({gameId:g.id, position:g.position, duration:g.length, beginAt:g.beginAt});
      continue;
    }
    const map = matches[0], previous = counted.at(-1);
    assert(!previous || previous.start_time+previous.duration <= map.start_time, 'reused, overlapping or unordered counted map');
    counted.push(map);
  }
  assert.deepEqual(wins, score);
  const extra = maps.filter(m => !counted.includes(m));
  const uncounted = extra.map(m => ({mapId:m.match_id, duration:m.duration,
    overlapsCounted:counted.filter(c => overlaps(c,m)).map(c => c.match_id)}));
  return {teams:teamIds.map(id => panda.opponents.find(t => t.id === id).name), valveTeamIds:node.teams, score,
    countedMapIds:counted.map(m => m.match_id), missing, uncounted,
    sourceComplete:missing.length === 0 && uncounted.every(m => m.overlapsCounted.length > 0)};
}

function explorerRows(receipt, sql) {
  assert.equal(receipt.endpoint,explorerUrl(sql));
  assert.equal(sha(receipt.body),receipt.sha256);
  const data = JSON.parse(receipt.body);
  assert(!data.err && data.rows.length === data.rowCount);
  return data.rows;
}

function verifyLocal(m, candidate, meta) {
  assert(candidate?.isPro === true && candidate.ingestState === 'accepted' && candidate.outcome?.status === 'verified');
  assert.deepEqual([meta.leagueId,meta.radiantProviderTeamId,meta.direProviderTeamId],
    [m.leagueid,m.radiant_team_id,m.dire_team_id]);
  assert.equal(candidate.radiantWin,m.radiant_win);
  assert.equal(candidate.outcome.matchId,m.match_id);
  assert.equal(candidate.outcome.dataRevision,candidate.dataRevision);
  const o = candidate.outcome;
  assert.equal(o.teamAWon ? o.teamAId : o.teamBId, m.radiant_win ? candidate.radiantTeamId : candidate.direTeamId);
  assert.equal(Date.parse(o.startedAt)/1000,m.start_time);
  assert.equal(Date.parse(o.completedAt)/1000,m.start_time+m.duration);
  assert.deepEqual(candidate.players,candidate.receiptPlayers);
  assert.deepEqual(sorted(candidate.players.map(p=>p.playerSlot)), sorted([0,1,2,3,4,128,129,130,131,132]));
  assert(candidate.players.every(p=>/^[1-9]\d*$/.test(p.sourceAccountId)));
  assert.equal(new Set(candidate.players.map(p=>p.sourceAccountId)).size,10);
}

async function stratzResult(file, digest) {
  const receipt = await pinned(root+file,digest);
  assert.equal(receipt.url,'https://api.stratz.com/graphql');
  assert.equal(sha(receipt.body),receipt.sha256);
  const result = JSON.parse(receipt.body);
  assert(!result.errors);
  return result.data;
}

export async function audit() {
  const [selection, corpus, inventory, receipt, schedule, details, ti] = await Promise.all([
    pinned(root+'bo3-elo-calibration.json',hashes.selection), pinned('.tools/s309-corpus-r2.json',hashes.corpus),
    pinned('.tools/s309-wallachia-replayed-inventory-profiles.json',hashes.inventory),
    pinned(root+'bo3-six-opendota.json',hashes.openDota), pinned(root+'bo3-six-pandascore.json',hashes.panda),
    pinned(root+'bo3-six-extra-maps.json',hashes.details), pinned(root+'bo3-six-ti-map.json',hashes.tiSearch),
  ]);
  const bytes = await readFile(root+'calibration-replication-valve.json.gz');
  assert.equal(sha(bytes),hashes.valve);
  const valve = Object.entries(JSON.parse(gunzipSync(bytes))).flatMap(([edition,s]) =>
    valveMembershipSource(Buffer.from(s.body),{file:edition,url:s.url,fetchedAt:s.fetchedAt,sha256:sha(s.body)},edition).rows);
  const explorer = explorerRows(receipt,query);
  assert.deepEqual(explorerRows(ti,tiQuery),[]);
  const league = await stratzResult('bo3-six-stratz.json',hashes.stratzLeague);
  assert.equal(league.league,null);
  const accounts = await stratzResult('bo3-six-stratz-accounts.json',hashes.stratzAccounts);
  assert.deepEqual(Object.keys(accounts).sort(),['p0','p1']);
  for (const player of Object.values(accounts)) {
    assert.deepEqual(player.matches.map(m=>[String(m.id),m.durationSeconds]),[['8959222564',2128]]);
  }
  assert.deepEqual(sorted(fixtures.map(f=>f[0])),sorted(selection.excluded.map(r=>r.seriesId)));
  const rows = fixtures.map(([seriesId,pandaId,teamIds]) => {
    const edition = selection.excluded.find(r=>r.seriesId === seriesId).edition;
    const nodes = valve.filter(n=>n.leagueId === edition && n.providerSeriesId === seriesId);
    assert.equal(nodes.length,1);
    const maps = explorer.filter(m=>m.target === seriesId);
    for (const d of details.rows.filter(d=>String(d.fields.series_id) === seriesId)) {
      assert(d.id === d.fields.match_id && d.source.endpoint === '/matches/'+d.id && !maps.some(m=>m.match_id===d.id));
      assert.deepEqual(d.issues,[]);
      const m = d.fields;
      maps.push({...m, leagueid:String(m.leagueid), series_id:String(m.series_id),
        radiant_team_id:String(m.radiant_team_id), dire_team_id:String(m.dire_team_id)});
    }
    const fixture = schedule.rows.find(m=>m.id === pandaId);
    const result = reconcile(nodes[0],fixture,teamIds,maps);
    const group = corpus.plans.flatMap(p=>p.groups).find(g=>g.providerSeriesId === seriesId);
    assert(group);
    const unlinked = [];
    for (const id of result.countedMapIds) {
      const m = maps.find(m=>m.match_id === id), c = inventory.source.candidates.find(c=>c.matchId === id);
      verifyLocal(m,c,inventory.metadata.find(v=>v.matchId === id));
      if (!group.mapIds.includes(id)) {
        assert(c.seriesId === null && c.seriesSourceMatched === false && m.series_id === null);
        unlinked.push(id);
      } else {
        assert(c.seriesSourceMatched && c.seriesId === group.maps.find(v=>v.id === id).seriesId);
      }
    }
    assert(group.mapIds.every(id=>result.countedMapIds.includes(id)), 'unexplained local series member');
    return {seriesId,edition,pandaId,...result,localGroupMapIds:group.mapIds,unlinked,
      status:result.sourceComplete ? 'ready_for_development_replay' : 'missing_counted_map'};
  });
  return {format:'bo3-six-series-source-audit-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'73d3a93',hashes,replayCandidates:rows.filter(r=>r.sourceComplete).length,rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out,...extra] = process.argv.slice(2);
  assert(out && !extra.length);
  await writeFile(out,JSON.stringify(await audit(),null,2)+'\n',{flag:'wx'});
}
