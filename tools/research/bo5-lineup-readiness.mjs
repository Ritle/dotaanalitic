import {createHash} from 'node:crypto';
import {RostersCacheDataSchema, RosterCatalogueBindingSchema, Steam32Schema} from '../../packages/contracts/dist/index.js';

const unique = ids => new Set(ids).size === ids.length;
const utc = field => `to_char(${field} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const positive = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const digest = text => createHash('sha256').update(text).digest('hex');

export function checkRegisteredFive(teamId, registered, links, selection) {
  const result = {teamId, registeredPlayers: registered.length, players: [], missingProviderPlayerIds: []};
  const stop = status => ({...result,status});
  if (!unique(registered)) return stop('identity_conflict');
  if (registered.length < 5) return stop('incomplete_roster');
  const five = registered.length === 5 ? registered : selection;
  if (!five) return stop('selection_missing');
  if (five.length !== 5 || !unique(five) || !five.every(id => registered.includes(id))) return stop('selection_conflict');
  for (const id of five) {
    const rows = links.filter(l => l.providerPlayerId === id);
    if (!rows.length) { result.missingProviderPlayerIds.push(id); continue; }
    const link = rows[0];
    if (!positive(link.playerId) || !Steam32Schema.safeParse(link.accountId).success ||
        rows.some(l => l.playerId !== link.playerId || l.accountId !== link.accountId)) return stop('identity_conflict');
    result.players.push(link);
  }
  if (['accountId','playerId'].some(k => !unique(result.players.map(p => p[k])))) return stop('identity_conflict');
  return stop(result.missingProviderPlayerIds.length ? 'accounts_incomplete' : 'ready');
}

export function checkOpponents(teams) {
  if (teams.some(t => t.status !== 'ready')) return 'lineups_incomplete';
  const players = teams.flatMap(t => t.players);
  return ['providerPlayerId','accountId','playerId'].every(k => unique(players.map(p => p[k])))
    ? 'ready' : 'opponent_identity_overlap';
}

// Preparations contain the exact expected local players for this fixture, including stand-ins.
async function preparedMatch(client,pair) {
  const {rows:[saved,previous]}=await client.query(`SELECT request,request_id::text,scenario_id::text,
      ${utc('created_at')} AS recorded FROM upcoming_forecast_preparations
    WHERE provider_match_id=$1 AND created_at<$2 AND isfinite(created_at)
    ORDER BY created_at DESC,request_id DESC LIMIT 2`,[pair.matchId,pair.firstMapAt]);
  if (!saved) return null;
  if (previous?.recorded===saved.recorded) return {status:'ambiguous_preparation',basis:'match_preparation',
    teams:pair.teams.map(teamId=>({teamId,status:'ambiguous_preparation'}))};
  const teams=[];
  for (const teamId of pair.teams) {
    const slots=['A','B'].filter(slot=>saved.request?.['providerTeam'+slot+'Id']===teamId);
    const lineup=slots.length===1 && saved.request['lineup'+slots[0]];
    if (!Array.isArray(lineup) || lineup.length!==5 || !lineup.every(p=>positive(p?.playerId)) ||
        !unique(lineup.map(p=>p.playerId))) { teams.push({teamId,status:'selection_conflict'}); continue; }
    const ids=lineup.map(p=>p.playerId);
    const links=await accountLinks(client,ids,pair.firstMapAt,true);
    const missing=ids.filter(id=>!links.some(p=>p.playerId===id));
    const invalid=links.some(p=>!positive(p.providerPlayerId) || !Steam32Schema.safeParse(p.accountId).success);
    const conflict=invalid || ['providerPlayerId','playerId','accountId'].some(k=>!unique(links.map(p=>p[k])));
    const status=conflict?'identity_conflict':missing.length?'accounts_incomplete':'ready';
    teams.push({teamId,status,players:links,missingPlayerIds:missing});
  }
  return {status:checkOpponents(teams),basis:'match_preparation',requestId:saved.request_id,
    scenarioId:saved.scenario_id,recorded:saved.recorded,teams};
}

async function stageRoster(client, stage, cutoff) {
  const {rows:[row]} = await client.query(`SELECT id::text, snapshot_text, snapshot_sha256, source_payload_sha256,
      ${utc('recorded_at')} AS recorded, ${utc('source_fetched_at')} AS fetched, recorded_at < $2 AS timely
    FROM upcoming_source_observations WHERE cache_key=$1
    ORDER BY (recorded_at < $2::timestamptz) DESC,
      CASE WHEN recorded_at < $2 THEN recorded_at END DESC,
      CASE WHEN recorded_at >= $2 THEN recorded_at END ASC,id DESC LIMIT 1`, ['tournament:'+stage,cutoff]);
  if (!row) return {status:'roster_missing'};
  const reference = {id:row.id,recorded:row.recorded,fetched:row.fetched,snapshotSha:row.snapshot_sha256,sourceSha:row.source_payload_sha256};
  let parsed;
  try { parsed = RostersCacheDataSchema.safeParse(JSON.parse(row.snapshot_text)); } catch { /* corrupt snapshot */ }
  if (digest(row.snapshot_text) !== row.snapshot_sha256 || !parsed?.success) return {status:'invalid_roster',reference};
  const {source,data} = parsed.data;
  if (source.endpoint !== '/tournaments/'+stage+'/rosters' || source.payloadSha256 !== row.source_payload_sha256 ||
      source.fetchedAt.replace('Z','000Z') !== row.fetched || !unique(data.map(t => t.providerTeamId)))
    return {status:'invalid_roster',reference};
  return {status:row.timely?'timely':'roster_late',reference,data};
}

async function accountLinks(client,ids,cutoff,byPlayer=false) {
  const key=byPlayer?'player_id':'external_player_id';
  const field=byPlayer?'playerId':'providerPlayerId';
  // Same precedence as PlayerCatalogueRepository.link, restricted to decisions already stored at cutoff.
  const {rows}=await client.query(`WITH explicit AS (
      SELECT DISTINCT ON (external_player_id) external_player_id::text AS "providerPlayerId",player_id::text AS "playerId",
        account_id AS "accountId",'global:'||id AS "decisionId",${utc('recorded_at')} AS recorded
      FROM provider_player_links WHERE external_player_id IN (SELECT external_player_id FROM provider_player_links WHERE ${key}=ANY($1::bigint[]) AND recorded_at<$2) AND recorded_at<$2
      ORDER BY external_player_id,id DESC
    ), latest AS (
      SELECT DISTINCT ON (provider_team_id) id,binding,recorded_at FROM expected_roster_catalogue_bindings
      WHERE recorded_at<$2 ORDER BY provider_team_id,revision DESC
    )
    SELECT * FROM explicit WHERE "${field}"=ANY($1::text[]) UNION ALL
    SELECT p->>'providerPlayerId',p->>'playerId',p->>'accountId','legacy:'||id,${utc('recorded_at')}
      FROM latest CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(binding->'players')='array' THEN binding->'players' ELSE '[]'::jsonb END) p
      WHERE p->>'${field}'=ANY($1::text[]) AND p->>'identityStatus'='verified' AND binding->'usable'='true'::jsonb
      AND NOT EXISTS (SELECT FROM provider_player_links mapped
        WHERE mapped.external_player_id::text=p->>'providerPlayerId' AND mapped.recorded_at<$2)
    ORDER BY "providerPlayerId","decisionId"`, [ids,cutoff]);
  // Multiple legacy team records may attest to the very same link.
  return [...new Map(rows.map(row=>[[row.providerPlayerId,row.playerId,row.accountId].join('/'),row])).values()];
}

async function resolveTeam(client,team,cutoff,roster) {
  const teamId=team.providerTeamId,ids=team.players.map(p=>p.providerPlayerId);
  const links=await accountLinks(client,ids,cutoff);
  let selection=null,selectionId=null;
  if (ids.length>5) {
    const {rows:[binding]}=await client.query(`SELECT id::text,binding FROM expected_roster_catalogue_bindings
      WHERE provider_team_id=$1 AND recorded_at<$2 ORDER BY revision DESC LIMIT 1`,[teamId,cutoff]);
    const saved=RosterCatalogueBindingSchema.safeParse(binding?.binding);
    if (saved.success && saved.data.usable && saved.data.providerTeamId===teamId && saved.data.source.rosterSha256===roster.sourceSha) {
      selection=saved.data.players.map(p=>p.providerPlayerId);
      selectionId=binding.id;
    }
  }
  const result=checkRegisteredFive(teamId,ids,links,selection);
  if (result.status==='accounts_incomplete') {
    const {rows}=await client.query(`SELECT DISTINCT external_player_id::text AS id FROM provider_player_links
      WHERE external_player_id=ANY($1::bigint[]) AND recorded_at >= $2 ORDER BY id`,[result.missingProviderPlayerIds,cutoff]);
    result.firstLinkedAfterCutoff=rows.map(r=>r.id);
  }
  return {...result,selectionId};
}

export async function lineupAudit(client,pair) {
  if (!pair.eligible) return {status:'pair_ineligible',pairStatus:pair.status,teams:[]};
  return auditExpectedFives(client,pair);
}

async function resolveRosterEntrant(client, receipt, teamId, cutoff) {
  const team=receipt.data?.find(t=>t.providerTeamId===teamId);
  if (!team) return {teamId,status:receipt.data?'team_missing':receipt.status};
  if (receipt.status!=='timely') return {teamId,status:receipt.status};
  const checked=await resolveTeam(client,team,cutoff,receipt.reference);
  const others=new Set(receipt.data.filter(t=>t.providerTeamId!==teamId).flatMap(t=>t.players.map(p=>p.providerPlayerId)));
  if (checked.players.some(p=>others.has(p.providerPlayerId))) checked.status='entrant_identity_overlap';
  return checked;
}

export async function auditStageEntrant(client,stage,cutoff,teamId) {
  const receipt=await stageRoster(client,stage,cutoff);
  return {roster:receipt.reference??null,team:await resolveRosterEntrant(client,receipt,teamId,cutoff)};
}

// Also usable for a retrospective coverage check when the finalist IDs are supplied from a later receipt.
export async function auditExpectedFives(client,pair) {
  const prepared=await preparedMatch(client,pair);
  if (prepared) return prepared;
  const receipt=await stageRoster(client,pair.stage,pair.firstMapAt);
  const teams=[];
  for (const teamId of pair.teams) teams.push(await resolveRosterEntrant(client,receipt,teamId,pair.firstMapAt));
  return {status:checkOpponents(teams),basis:'tournament_registration',roster:receipt.reference??null,teams};
}
