import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {sharedExposure} from './shared-exposure.mjs';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';
import {findMapGroups,sameIds,validMapList} from './bo5-map-inventory.mjs';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';

const directory = '.tools/bo5-inventory-20261128';
mkdirSync(directory, {recursive:true});
const name = process.argv[2] ?? 's3-09-bo5-archive-20261128';
assert(/^[a-z0-9-]+$/.test(name));
const output = directory + '/' + name + '.json';
assert(!existsSync(output),'Report already exists');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = {};
function archive(path) {
  const bytes = readFileSync(path);
  inputs[path] = digest(bytes);
  return JSON.parse(bytes);
}
const corpusPath = '.tools/s309-corpus-r2.json';
const corpus = archive(corpusPath);
assert.equal(inputs[corpusPath], 'ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a');
const registry = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
assert(registry.revisions.length > 0);
const exposedMaps = new Set(registry.inventory.mapIds);
const exposedSeries = new Set(registry.inventory.openDotaSeriesIds);
const exposedMeetings = new Set(registry.inventory.pandaScoreMeetingIds);
const groups = corpus.plans.flatMap(plan => plan.groups).filter(group => group.bestOf === 5);
assert(groups.every(group => exposedSeries.has(group.providerSeriesId) || group.mapIds.some(id => exposedMaps.has(id))),
  'Review only previously exposed local groups');
const audits = new Map(corpus.audit.rows.map(row => [row.providerSeriesId,row]));
const editions = new Map();

// Project match membership only. No scores, winners, bracket paths or team placements in the cache.
function project(league, bytes, source) {
  const raw = JSON.parse(bytes);
  assert.equal(String(raw.info.league_id),league);
  assert(Array.isArray(raw.series_infos) && Array.isArray(raw.node_groups));
  const nodes = [];
  function walk(group) {
    for (const n of group.nodes ?? []) if (n.node_type === 3) {
      nodes.push({id:String(n.series_id), completed:n.is_completed === true && n.has_started === true,
        maps:n.matches.map(m => String(m.match_id))});
    }
    for (const child of group.node_groups ?? []) walk(child);
  }
  raw.node_groups.forEach(walk);
  return {league,name:raw.info.name,source,rawSha256:digest(bytes),nodes,
    series:raw.series_infos.filter(s => s.series_type === 2).map(s => ({
      id:String(s.series_id),teams:[String(s.team_id_1),String(s.team_id_2)],maps:s.match_ids.map(String)
    }))};
}

const bundle = archive('.tools/bo3-favourite-replication-valve.json');
async function readLeague(league) {
  const saved = directory + '/league-' + league + '.json';
  if (!existsSync(saved)) {
    const url = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=' + league + '&delay_seconds=0';
    const candidates = ['.tools/h2-membership-valve-20261123/' + league + '.json',
      ...({'16935':['.tools/s1-08-bo2-valve-league.json'],'17765':['.tools/s3-01-e1-valve-league.json']}[league] ?? [])];
    const path = candidates.find(existsSync);
    let bytes, source;
    if (path) {
      bytes = readFileSync(path);
      source = {path,url};
    } else if (bundle[league]) {
      assert.equal(bundle[league].url,url);
      bytes = Buffer.from(bundle[league].body);
      source = {url,fetchedAt:bundle[league].fetchedAt};
    } else {
      await delay(1000);
      const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(20000)});
      assert.equal(response.status,200,'Valve HTTP '+response.status);
      bytes = Buffer.from(await response.arrayBuffer());
      source = {url,fetchedAt:new Date().toISOString()};
    }
    writeFileSync(saved,JSON.stringify(project(league,bytes,source)),{flag:'wx'});
  }
  const record = archive(saved);
  assert.equal(record.league,league);
  return record;
}
for (const id of new Set(groups.map(g => String(g.maps[0].externalLeague)))) editions.set(id,await readLeague(id));

const years = ['2020-calendar','2021-calendar','2022-schedule','2023-schedule','2024-screen'];
const meetings = [], calendars = [];
for (const key of years) {
  const file = archive('.tools/s3-09-bo3-' + key + '-input.json');
  const extra = key === '2022-schedule' ? archive('.tools/s3-09-liquipedia-tier-list-crosscheck.json') :
    key === '2023-schedule' ? archive('.tools/s3-09-bo3-earlier-elo-input.json') : null;
  const metadata = (file.maps ?? file.openDota ?? extra.metadata).rows;
  for (const edition of file.editions ?? file.base.sources.map(item => item.source)) {
    if (!edition.meetings) continue;
    const {rows,total} = edition.meetings;
    assert.equal(rows.length,total);
    const cat = edition.cat ?? edition.catalogue;
    const name = edition.name ?? [cat.league,cat.name].join(' ');
    const editionId = String(edition.edition ?? cat.id);
    calendars.push({editionId,name,leagueId:String(edition.leagueId),meetings:total});
    const grid = (edition.native ?? edition.valve ?? extra?.grids.find(g =>
      String(g.leagueId ?? new URL(g.url).searchParams.get('league_id')) === String(edition.leagueId)))?.grid;
    for (const m of rows.filter(m => m.format === 5)) {
      const played = m.games.filter(g => g.status === 'finished').sort((a,b) => a.position-b.position);
      const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore);
      const playedBeforeCutoff = m.status === 'finished' && m.forfeit === false &&
        played.length >= 3 && played.length <= 5 && Date.parse(m.beginAt) < Date.parse(m.endAt) && Date.parse(m.endAt) < cutoff &&
        m.games.every(g => ['finished','not_started'].includes(g.status)) && played.every((g,i) =>
          g.forfeit === false && g.position === i+1 && Date.parse(g.beginAt) < Date.parse(g.endAt) &&
          Date.parse(g.endAt) < cutoff && (!i || Date.parse(played[i-1].endAt) <= Date.parse(g.beginAt)));
      const candidates = playedBeforeCutoff ? findMapGroups(played,metadata,String(edition.leagueId),cutoff) : [];
      const native = candidates.length === 1 ? candidates[0] : null;
      const ids = native?.maps ?? played.map(g => g.nativeId == null ? null : String(g.nativeId));
      const infos = (grid?.infos ?? []).filter(i => i.maps.some(id => ids.includes(id)));
      const nodes = (grid?.nodes ?? []).filter(n => n.maps.some(id => ids.includes(id)));
      const valveList = validMapList(ids) && infos.length === 1 && infos[0].type === 2 && sameIds(ids,infos[0].maps) &&
        (!nodes.length || (nodes.length === 1 && nodes[0].type === 3 && nodes[0].started && nodes[0].completed &&
          nodes[0].seriesId === infos[0].seriesId && sameIds(ids,nodes[0].maps)));
      const stage = (cat?.stages ?? edition.stages?.rows ?? []).find(s => s.id === m.stage);
      meetings.push({id:String(m.id),editionId,name,year:key.slice(0,4),leagueId:String(edition.leagueId),stage:stage?.name ?? null,
        playedBeforeCutoff,playedMaps:played.length,mapIds:ids,candidates:candidates.map(c => c.id),
        openDotaSeriesId:native?.id ?? null,valveList,completeNativeIds:validMapList(ids),
        overlap:exposedMeetings.has(String(m.id)) || ids.some(id => exposedMaps.has(id)) ||
          (native !== null && exposedSeries.has(native.id)), independentConfirmed:false});
    }
  }
}
assert.equal(new Set(meetings.map(m => m.id)).size,meetings.length);
const matched = meetings.filter(m => m.openDotaSeriesId);
assert.equal(new Set(matched.flatMap(m => m.mapIds)).size,matched.flatMap(m => m.mapIds).length,'Nonexclusive map match');

// Prior search snippets displayed finalist/placement information for these editions.
// Keep them identifiable for an exposure review without retrieving any placements.
const placementReview = new Set(['11517','12964','14173','14388']);
const confirmed = matched.filter(m => m.valveList);
const firstMaps = confirmed.map(m => m.mapIds[0]).sort();
assert(firstMaps.length && firstMaps.every(id => /^[1-9]\d*$/.test(id)));
const query = 'SELECT match_id::text,player_slot,account_id::text FROM player_matches WHERE match_id IN (' +
  firstMaps.join(',') + ') ORDER BY match_id,player_slot';
const slotFile = directory + '/first-map-slots.json';
if (!existsSync(slotFile)) {
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(40000)});
  assert.equal(response.status,200,'OpenDota HTTP '+response.status+' Retry-After '+response.headers.get('retry-after'));
  const bytes = Buffer.from(await response.arrayBuffer());
  const data = JSON.parse(bytes);
  assert.equal(data.err ?? null,null);
  assert.equal(data.rowCount,data.rows.length);
  writeFileSync(slotFile,JSON.stringify({query,rawSha256:digest(bytes),fetchedAt:new Date().toISOString(),rows:data.rows}),{flag:'wx'});
}
const receipt = archive(slotFile);
assert.equal(receipt.query,query);
assert(receipt.rows.every(row => firstMaps.includes(row.match_id)));
const roundFile = directory + '/pandascore-rounds.json';
if (!existsSync(roundFile)) {
  const url = new URL('https://api.pandascore.co/dota2/matches');
  url.search = new URLSearchParams({'filter[id]':meetings.map(m => m.id).join(','),per_page:'100',page:'1'});
  assert(process.env.PANDASCORE_API_TOKEN);
  const localDb = createDatabase(process.env.DATABASE_URL);
  try {
    const budget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(localDb));
    await budget.beforeRequest();
    const response = await fetch(url,{headers:{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},
      redirect:'error',signal:AbortSignal.timeout(30000)});
    const remaining = response.headers.get('x-rate-limit-remaining');
    await budget.observe(response.status,retryAfterMilliseconds(response.headers.get('retry-after'),Date.now()),
      remaining === null ? null : Number(remaining));
    assert.equal(response.status,200,'PandaScore HTTP '+response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    const rows = JSON.parse(bytes).map(m => {
      const title = m.name.split(':')[0].trim();
      const round = /^grand[ -]?finals?$/i.test(title) ? 'grand_final' :
        /^finals?$/i.test(title) ? 'final' : 'other_or_unspecified';
      return {id:String(m.id),edition:String(m.serie_id),format:m.number_of_games,round};
    });
    assert(sameIds(rows.map(r => r.id),meetings.map(r => r.id)));
    writeFileSync(roundFile,JSON.stringify({url:url.href,fetchedAt:new Date().toISOString(),rawSha256:digest(bytes),rows}),{flag:'wx'});
  } finally { await localDb.destroy(); }
}
const rounds = archive(roundFile).rows;
for (const meeting of meetings) {
  const round = rounds.find(r => r.id === meeting.id);
  assert(round?.format === 5 && round.edition === meeting.editionId);
  meeting.round = round.round;
  meeting.priorPlacementReview = placementReview.has(meeting.leagueId);
  if (!meeting.valveList || !meeting.openDotaSeriesId) continue;
  const slots = receipt.rows.filter(r => r.match_id === meeting.mapIds[0]);
  meeting.archivedAccountSlots = slots.length;
  meeting.archivedFiveEach = slots.length === 10 && slots.every((s,i) => s.player_slot === (i<5?i:i+123) &&
    /^[1-9]\d*$/.test(s.account_id) && BigInt(s.account_id)<4294967295n) && new Set(slots.map(s => s.account_id)).size === 10;
}

async function roster(db,mapId) {
  const {rows:slots} = await db.query(`SELECT m.started_at,mp.player_slot,mp.player_id::text,mp.source_account_id::text,
    mp.team_id=CASE WHEN mp.player_slot<128 THEN m.radiant_team_id ELSE m.dire_team_id END AS team_matches
    FROM matches m JOIN match_players mp ON mp.match_id=m.id
    WHERE m.id=$1 AND m.is_pro IS TRUE ORDER BY mp.player_slot`,[mapId]);
  const reconstructed = slots.length === 10 && slots.every((s,i) => s.team_matches && s.player_slot === (i<5?i:i+123) &&
    /^[1-9]\d*$/.test(s.player_id) && /^[1-9]\d*$/.test(s.source_account_id) && BigInt(s.source_account_id)<4294967295n) &&
    new Set(slots.map(s => s.player_id)).size === 10 && new Set(slots.map(s => s.source_account_id)).size === 10;
  if (!reconstructed) return {reconstructed:false,documented:false};
  const proofs = await db.query(`SELECT review_state,value FROM match_field_observations
    WHERE match_id=$1 AND field_name='context.lineup' AND availability_class='verified_asof'
    AND known_at < $2 AND known_at <= fetched_at AND (event_at IS NULL OR event_at < $2)
    AND btrim(evidence_ref)<>'' AND earliest_stage='pre_match' AND review_state IN ('accepted','conflict')`,
    [mapId,slots[0].started_at]);
  const proofMatches = p => p.review_state === 'accepted' && Array.isArray(p.value) && p.value.length === 10 &&
    slots.every(s => p.value.some(v => v.playerSlot === s.player_slot && v.playerId === s.player_id));
  return {reconstructed,documented:proofs.rowCount > 0 && proofs.rows.every(proofMatches)};
}

const db = new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
const local = [];
try {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  for (const g of groups) {
    const league = editions.get(String(g.maps[0].externalLeague));
    const observed = g.maps.toSorted((a,b) => a.startedAt.localeCompare(b.startedAt));
    const first = observed[0];
    const candidates = league.series.filter(s => s.maps.some(id => g.mapIds.includes(id)));
    const native = candidates.length === 1 ? candidates[0] : null;
    const complete = Boolean(native && validMapList(native.maps) && sameIds(native.maps,g.mapIds) &&
      sameIds(native.teams,[first.externalRadiant,first.externalDire].map(String)));
    const nodes = native ? league.nodes.filter(n => n.id === native.id || n.maps.some(id => g.mapIds.includes(id))) : [];
    const nodeConfirmed = complete && nodes.length === 1 && nodes[0].id === native.id &&
      nodes[0].completed && sameIds(nodes[0].maps,g.mapIds);
    const {reconstructed,documented} = await roster(db,first.id);
    const terminal = audits.get(g.providerSeriesId).terminalObserved;
    local.push({seriesId:g.providerSeriesId,leagueId:league.league,name:league.name,year:first.startedAt.slice(0,4),
      mapIds:g.mapIds,earliestObservedMap:first.id,nativeSeriesId:native?.id ?? null,nativeMapIds:native?.maps ?? null,
      exposed:true,terminal,completeInventory:complete,completedNode:nodeConfirmed,
      fullSeries:complete && terminal && (nodes.length === 0 || nodeConfirmed),
      earliestObservedFiveEach:reconstructed,firstMapFiveEach:complete && reconstructed,
      documentedPrematch:complete && documented});
  }
  for (const meeting of matched) {
    if (meeting.valveList) meeting.firstMapRoster = await roster(db,meeting.mapIds[0]);
  }
  await db.query('COMMIT');
} finally { await db.end(); }
const report = {format:'bo5-archive-inventory-v1',cutoff:SERIES_RELEASE_SCOPE.completedBefore,
  inputs,revisions:registry.revisions,registryObservedAt:registry.observedAt,local,calendars,meetings};
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
