import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDatabase, sql } from '../../packages/db/dist/index.js';
import { valveMembershipSource } from './series-membership-core.mjs';

const evidence = new URL('../../docs/evidence/s3-09-dl25-spirit-chimera-map-link.json', import.meta.url);
const evidenceSha = '2fc5a40e8220210f7e191e8be5d42f8dc484cb556c1fc14fa0e8b6a0c5e21ba6';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const iso = seconds => new Date(seconds * 1000).toISOString();
const edition = '17765', nativeSeries = '953894';
// Manual projection of the three numbered "Match ID" fields on this DLTV meeting.
const listing = { provider:'dltv', meetingId:'418273',
  url:'https://dltv.org/matches/418273/chimera-vs-team-spirit-dreamleague-season-25',
  mapIds:['8195843134','8196015197','8196103081'] };
const slots = [0,1,2,3,4,128,129,130,131,132];

async function canonicalData(db) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const maps = (await sql`SELECT m.id::text, s.provider_series_id AS series, l.opendota_league_id::text AS league,
      m.is_pro, m.ingest_state, m.started_at, m.duration_seconds AS duration, m.radiant_win, s.best_of,
      rt.opendota_team_id::text AS radiant, dt.opendota_team_id::text AS dire
      FROM matches m JOIN series s ON s.id=m.series_id JOIN leagues l ON l.id=m.league_id
      JOIN teams rt ON rt.id=m.radiant_team_id JOIN teams dt ON dt.id=m.dire_team_id
      WHERE s.provider='opendota' AND s.provider_series_id=${nativeSeries} AND l.opendota_league_id=${edition}
      ORDER BY m.started_at,m.id`.execute(tx)).rows;
    const players = (await sql`SELECT mp.player_slot AS slot,mp.side,mp.source_account_id::text AS account,
      p.opendota_account_id::text AS linked_account, p.id::text AS player, t.opendota_team_id::text AS team
      FROM match_players mp LEFT JOIN players p ON p.id=mp.player_id LEFT JOIN teams t ON t.id=mp.team_id
      WHERE mp.match_id=${listing.mapIds[0]} ORDER BY mp.player_slot`.execute(tx)).rows;
    const raw = (await sql`SELECT id::text,canonical_match_id::text AS map, payload_sha256 AS sha256,fetched_at,known_at,
      source_payload FROM provider_ingest_receipts WHERE provider='opendota' AND status='accepted'
      AND provider_match_id=canonical_match_id::text AND canonical_match_id=ANY(${listing.mapIds}::bigint[])
      ORDER BY canonical_match_id,id::bigint`.execute(tx)).rows;
    const receipts = raw.map(({source_payload:p,...receipt}) => ({...receipt, sourceMap:String(p.match_id),
      series:String(p.series_id), league:String(p.leagueid), startedAt:iso(p.start_time),
      duration:p.duration, radiantWin:p.radiant_win, radiant:String(p.radiant_team_id), dire:String(p.dire_team_id),
      ...(receipt.map===listing.mapIds[0] ? {players:p.players.map(r=>({slot:r.player_slot,account:String(r.account_id)})).sort((a,b)=>a.slot-b.slot)} : {})}));
    return {maps,players,receipts};
  });
}

export function reconcile({valve,panda,canonical,listing:card}) {
  const {node,seriesInfo} = valve;
  assert.equal(card.meetingId,listing.meetingId); assert.deepEqual(card.mapIds,listing.mapIds);
  assert.equal(node.providerSeriesId,nativeSeries); assert.equal(node.leagueId,edition);
  assert.equal(node.bestOf,3); assert.deepEqual(node.reasons,[]);
  assert.deepEqual(node.mapIds,card.mapIds); assert.deepEqual(node.matches.map(r=>r.id),card.mapIds);
  assert.equal(String(seriesInfo.series_id),nativeSeries); assert.deepEqual(seriesInfo.match_ids,card.mapIds);
  const {maps,players,receipts} = canonical;
  assert.deepEqual(maps.map(m=>m.id),card.mapIds);
  assert.equal(panda.meetingId,'1126260'); assert.equal(panda.editionId,'9047');
  assert.equal(panda.bestOf,3); assert.equal(panda.stage,'Playoffs');
  const teamLinks = new Map([['1669','7119388'],['134133','9634742']]);
  assert.deepEqual(panda.opponents.map(t=>t.id).sort(),[...teamLinks.keys()].sort());
  assert.deepEqual([...node.teams].sort(),[...teamLinks.values()].sort());
  const games = [...panda.games].sort((a,b)=>a.position-b.position);
  assert.equal(games.length,maps.length); assert.equal(new Set(games.map(g=>g.id)).size,games.length);
  const lengths = games.map(g=>g.duration);
  const candidates = valve.bo3Slots.filter(s=>s.durations.length===lengths.length && s.durations.every((n,i)=>n===lengths[i]));
  assert.deepEqual(candidates.map(s=>s.nodeId),[node.nodeId], 'ordered durations ambiguous or absent in Valve edition');
  for (const [i,map] of maps.entries()) {
    const game=games[i], official=node.matches[i];
    assert(map.is_pro===true && map.ingest_state==='accepted' && map.best_of===3 && typeof map.radiant_win==='boolean');
    assert.equal(map.series,nativeSeries); assert.equal(map.league,edition);
    assert.deepEqual([map.radiant,map.dire].sort(),[...node.teams].sort());
    assert.equal(game.position,i+1); assert.equal(game.parent,panda.meetingId);
    assert.equal(game.finished,true); assert.equal(game.forfeit,false);
    assert.equal(map.duration,official.duration); assert.equal(game.duration,map.duration);
    assert.equal(official.winner,map.radiant_win ? map.radiant : map.dire);
    assert.equal(teamLinks.get(game.winner),official.winner);
    if (i) assert(Date.parse(map.started_at)>=Date.parse(maps[i-1].started_at)+1000*maps[i-1].duration);
    const accepted=receipts.filter(r=>r.map===map.id); assert(accepted.length>0);
    for (const r of accepted) {
      assert.equal(r.sourceMap,map.id); assert.equal(r.series,map.series); assert.equal(r.league,map.league);
      assert.equal(r.duration,map.duration); assert.equal(r.startedAt,map.started_at); assert.equal(r.radiantWin,map.radiant_win);
      assert.equal(r.radiant,map.radiant); assert.equal(r.dire,map.dire);
      if (i===0) assert.deepEqual(r.players,players.map(({slot,account})=>({slot,account})));
    }
  }
  const first=maps[0];
  assert.equal(iso(seriesInfo.start_time),first.started_at); assert.deepEqual(players.map(p=>p.slot),slots);
  assert.equal(new Set(players.map(p=>p.player)).size,10); assert.equal(new Set(players.map(p=>p.account)).size,10);
  for (const p of players) {
    const side=p.slot<5?'radiant':'dire';
    assert(/^[1-9]\d*$/.test(p.player) && /^[1-9]\d*$/.test(p.account) && BigInt(p.account)<4294967295n);
    assert.equal(p.linked_account,p.account); assert.equal(p.side,side); assert.equal(p.team,first[side]);
  }
  return {seriesId:nativeSeries,firstMapId:first.id,canonicalStart:first.started_at,
    pandaScheduleMinusStartSeconds:(Date.parse(panda.scheduledAt)-Date.parse(first.started_at))/1000,
    pandaGameOneMinusStartSeconds:(Date.parse(games[0].beginAt)-Date.parse(first.started_at))/1000,
    valveBo3Checked:valve.bo3Slots.length, matchingOrderedDurations:candidates.length,
    binding:{dltv:'explicit_native_map_ids',valve:'explicit_native_map_ids',panda:'unique_ordered_durations_and_winners_no_shared_map_key'},
    firstFives:{radiant:players.slice(0,5).map(p=>p.account),dire:players.slice(5).map(p=>p.account)},
    historicalLineup:true,preStartLineupVerified:false,independent:false,issuedForecast:false};
}

async function capture(valveFile,pandaFile) {
  const audit=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-series-membership.json',import.meta.url)));
  const reference=audit.inputs.valveSources.find(r=>r.receipt.url.includes('league_id='+edition+'&'));
  const bytes=await readFile(valveFile);
  const {rows,source}=valveMembershipSource(bytes,reference.receipt,reference.path);
  const node=rows.find(r=>r.providerSeriesId===nativeSeries);
  const seriesInfo=JSON.parse(bytes).series_infos.find(r=>String(r.series_id)===nativeSeries);
  const {match:m,...receipt}=JSON.parse(await readFile(pandaFile));
  assert.equal(m.league_id,4125); assert.equal(m.status,'finished'); assert.equal(m.forfeit,false);
  assert(m.games.every(g=>g.steam_match_id==null && g.dota_match_id==null));
  const panda={...receipt,meetingId:String(m.id),editionId:String(m.serie_id),stage:m.tournament.name,
    stageId:String(m.tournament_id),bestOf:m.number_of_games,scheduledAt:m.scheduled_at,
    opponents:m.opponents.map(o=>({id:String(o.opponent.id),name:o.opponent.name})),
    games:m.games.map(g=>({id:String(g.id),parent:String(g.match_id),position:g.position,
      duration:g.length,winner:String(g.winner.id),beginAt:g.begin_at,finished:g.finished,forfeit:g.forfeit}))};
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const input={listing,valve:{source,node,seriesInfo,bo3Slots:rows.filter(r=>r.bestOf===3).map(r=>({
      nodeId:r.nodeId,durations:r.matches.map(m=>m.duration)}))},panda,
      canonical:JSON.parse(JSON.stringify(await canonicalData(db)))};
    const report={format:'dl25-development-bo3-map-link-v1',input,result:reconcile(input)};
    await writeFile(evidence,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  } finally {await db.destroy();}
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [mode,...args]=process.argv.slice(2);
  if (mode==='capture' && args.length===2) await capture(...args);
  else assert(['verify','verify-db'].includes(mode) && !args.length,'expected verify, verify-db or capture VALVE_JSON PANDASCORE_RECEIPT_JSON');
  const bytes=await readFile(evidence), report=JSON.parse(bytes);
  if (mode!=='capture') assert.equal(sha(bytes),evidenceSha,'frozen evidence changed');
  assert.deepEqual(reconcile(report.input),report.result);
  if (mode==='verify-db') {
    const db=createDatabase(process.env.DATABASE_URL);
    try { assert.deepEqual(JSON.parse(JSON.stringify(await canonicalData(db))),report.input.canonical); }
    finally { await db.destroy(); }
  }
  console.log(sha(bytes),JSON.stringify(report.result));
}
