import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {RostersCacheDataSchema} from '../../packages/contracts/dist/index.js';
import {auditStageEntrant} from './bo5-lineup-readiness.mjs';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {pinned, sha} from './bo3-premier-details.mjs';
import {readStageSources} from './review-dl30-swiss-stage.mjs';

const normalize = name => name?.trim().replace(/\s+/g, ' ').toLowerCase();

export function organizerTeams(html) {
  const teams = Array.from(html.matchAll(/<h3 class="elementor-image-box-title">([^<>&]+)<\/h3>/g), match => match[1].trim());
  assert(teams.length === 24 && new Set(teams.map(normalize)).size === 24 && teams.every(Boolean),
    'verify the full list of ESL participants');
  return teams;
}

export function previousRosterCandidate(name, snapshots) {
  const normalized = normalize(name);
  const entries = snapshots.flatMap(snapshot =>
    snapshot.data.filter(team => normalize(team.name) === normalized)
      .map(team => ({stageId:snapshot.stageId, teamId:team.providerTeamId})));
  if (!entries.length) return {status:'no_saved_candidate'};
  if (new Set(entries.map(entry => entry.teamId)).size !== 1) return {status:'ambiguous_team_name'};
  return {status:'candidate', ...entries[0]};
}

function mainStages(editions) {
  const candidates = editions.filter(edition => edition.slug === 'dreamleague-30-2026' &&
    edition.league_id === 4125 && String(edition.season) === '30' && edition.year === 2026);
  assert.equal(candidates.length, 1, 'main edition must be unique');
  const [edition] = candidates;
  const stages = edition.tournaments.map(stage => {
    assert(stage.serie_id === edition.id && stage.league_id === 4125 && Number.isSafeInteger(stage.id));
    return {id:String(stage.id),name:stage.name,beginAt:stage.begin_at,endAt:stage.end_at};
  });
  assert.equal(new Set(stages.map(stage => stage.id)).size,stages.length,'duplicate stage');
  return {id:String(edition.id),stages};
}

async function savedInputs(client, main, cutoff) {
  const observations = await client.query(`SELECT snapshot_text,snapshot_sha256,source_fetched_at
    FROM forecast_schedule_observations_v2 WHERE recorded_at < $1 ORDER BY source_fetched_at DESC,page,id DESC`,[cutoff]);
  const matches = new Map();
  for (const row of observations.rows) {
    assert.equal(sha(row.snapshot_text), row.snapshot_sha256);
    for (const match of JSON.parse(row.snapshot_text).data) {
      if (match.league?.providerLeagueId === '4125' && match.eventSeries?.providerEventSeriesId === main.id &&
          !matches.has(match.providerMatchId)) matches.set(match.providerMatchId,match);
    }
  }
  const stages = await client.query(`SELECT * FROM (
    SELECT DISTINCT ON(cache_key) id,substring(cache_key from 12) AS stage_id,recorded_at,snapshot_text,snapshot_sha256
    FROM upcoming_source_observations WHERE recorded_at < $1 AND cache_key LIKE 'tournament:%'
    ORDER BY cache_key,recorded_at DESC,id DESC
  ) latest ORDER BY recorded_at DESC,id DESC`,[cutoff]);
  const snapshots = stages.rows.map(row => {
    assert.equal(sha(row.snapshot_text), row.snapshot_sha256);
    return {stageId:row.stage_id, data:RostersCacheDataSchema.parse(JSON.parse(row.snapshot_text)).data};
  });
  return {matches:[...matches.values()], observations:observations.rowCount,
    lastFetchedAt:observations.rows[0]?.source_fetched_at??null,snapshots};
}

async function audit({capture, rosterPath, rosterSha, checkedAt}) {
  assert.equal(new Date(checkedAt).toISOString(),checkedAt);
  const {bodies,sources} = await readStageSources(capture,checkedAt);
  const main = mainStages(bodies.editions);
  const participants = organizerTeams(bodies.calendar);
  const fresh = RostersCacheDataSchema.parse(await pinned(rosterPath,rosterSha));
  assert(fresh.source.fetchedAt < checkedAt && main.stages.some(stage =>
    fresh.source.endpoint === '/tournaments/'+stage.id+'/rosters'), 'roster outside the inspected scope');
  const mainIds = new Set(main.stages.map(stage => stage.id));
  return readSnapshot(process.env.DATABASE_URL, async client => {
    const saved = await savedInputs(client,main,checkedAt);
    const earlier = saved.snapshots.filter(snapshot => !mainIds.has(snapshot.stageId));
    const current = saved.snapshots.filter(snapshot => mainIds.has(snapshot.stageId));
    const teams = [];
    for (const name of participants) {
      const readiness = {};
      for (const [field,snapshots] of [['savedStage',current],['earlierStageCandidate',earlier]]) {
        const selection = previousRosterCandidate(name,snapshots);
        if (selection.status !== 'candidate') readiness[field] = selection;
        else {
          const found = await auditStageEntrant(client,selection.stageId,checkedAt,selection.teamId);
          readiness[field] = {stageId:selection.stageId,...found};
        }
      }
      teams.push({name,...readiness});
    }
    const statuses = field => {
      const summary = {};
      for (const entry of teams) {
        const status = entry[field].team?.status ?? entry[field].status;
        summary[status] = (summary[status] ?? 0) + 1;
      }
      return summary;
    };
    return {format:'dl30-lineup-readiness-v1',checkedAt,sources,main,
      savedSchedule:{observations:saved.observations,lastFetchedAt:saved.lastFetchedAt,matches:saved.matches},
      stageSnapshots:current.map(snapshot => ({id:snapshot.stageId,teams:snapshot.data.length})),
      providerRoster:{sha256:rosterSha,source:fresh.source,teams:fresh.data.length},
      nameMatching:'diagnostic_only',
      counts:{participants:teams.length,savedStage:statuses('savedStage'),earlierStage:statuses('earlierStageCandidate')},
      teams};
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [capture,rosterPath,rosterSha,checkedAt,out,...extra] = process.argv.slice(2);
  assert(capture && rosterPath && /^[0-9a-f]{64}$/.test(rosterSha) && checkedAt && out && !extra.length);
  const body = JSON.stringify(await audit({capture,rosterPath,rosterSha,checkedAt}),null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body));
}
