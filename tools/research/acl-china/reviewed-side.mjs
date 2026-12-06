import assert from 'node:assert/strict';
import {sql} from '../../../packages/db/dist/index.js';

const firstMap = '8794511950';
const secondMap = '8794593044';

export function verifySideSources(html, demo) {
  assert.equal(demo.matchId, secondMap);
  assert.equal(demo.leagueId, '19575');
  assert.equal(demo.direTeamId, null);
  assert.equal(String(demo.radiantTeamId), '9351740');
  assert.equal(demo.winnerGameTeam, 2);
  const structured = html.toString().replaceAll(String.fromCharCode(92,34), '"');
  assert.match(structured, /"gameNumber":2,"sourceMatchId":8794593044,"status":"FINISHED_UNPARSED","radiantTeamId":146,"radiantTeamName":"Yakult Brothers","direTeamId":88,"direTeamName":"Cloud Dawning","radiantWin":true,"durationSeconds":2500/);
  assert.equal(demo.players.length, 10);
  for (const team of [2,3]) assert.equal(demo.players.filter(p=>p.gameTeam===team).length, 5);
  assert(demo.players.every(p=>typeof p.steam32==='string' && /^[1-9]\d*$/.test(p.steam32)));
  assert.equal(new Set(demo.players.map(p=>p.steam32)).size, 10);
  return demo.players;
}

export async function inspectReviewedSide(tx, inputs) {
  const {rows:[map]} = await sql`SELECT m.radiant_team_id::text AS radiant, one.radiant_team_id::text AS dire
    FROM matches m JOIN matches one ON one.id=${firstMap} AND one.series_id=m.series_id
    JOIN series s ON s.id=m.series_id AND s.provider='pandascore' AND s.provider_series_id=${inputs.panda.pandaScoreMeetingId}
    JOIN teams a ON a.id=m.radiant_team_id AND a.id=one.dire_team_id AND a.opendota_team_id=9351740
    JOIN teams b ON b.id=one.radiant_team_id AND b.opendota_team_id=9894442
    WHERE m.id=${secondMap} AND m.dire_team_id IS NULL AND m.map_number=2 AND one.map_number=1
      AND m.is_pro IS TRUE AND one.is_pro IS TRUE`.execute(tx);
  assert(map, 'ACL_SIDE_BINDING_CHANGED');
  const {rows:slots} = await sql`SELECT match_id::text AS id,player_slot,source_account_id::text AS account
    FROM match_players WHERE match_id IN (${firstMap},${secondMap})`.execute(tx);
  for (const [team, startsAt] of [[2,0],[3,128]]) {
    const expected = inputs.sidePlayers.filter(p=>p.gameTeam===team).map(p=>p.steam32).sort();
    for (const [id, start] of [[secondMap,startsAt],[firstMap,128-startsAt]]) {
      const actual = slots.filter(p=>p.id===id && p.player_slot>=start && p.player_slot<start+5).map(p=>p.account).sort();
      assert.deepEqual(actual, expected, 'ACL_SIDE_PLAYERS_CHANGED');
    }
  }
  const observation = {
    matchId:secondMap, fact:{field:'teams',value:{radiantTeamId:map.radiant,direTeamId:map.dire}},
    eventAt:null, knownAt:null, fetchedAt:inputs.panda.valveReplay.observedAt, provider:'dotascore', providerRecordId:'785',
    evidenceRef:'sha256:'+inputs.pandaSha, adapterVersion:'acl-reviewed-sides-v1',
    availability:'retrospective_fact', earliestStage:'post_match', reviewState:'accepted'
  };
  const {rows:existing} = await sql`SELECT value,review_state,provider,evidence_ref,provider_record_id,known_at,
      earliest_stage,availability_class,context_sha256
    FROM match_field_observations WHERE match_id=${secondMap} AND field_name='context.teams'
    AND review_state IN ('accepted','conflict') AND earliest_stage='post_match' AND context_sha256 IS NOT NULL`.execute(tx);
  for (const row of existing) {
    assert.equal(row.review_state,'accepted','ACL_SIDE_CONFLICT');
    assert.deepEqual(row.value,observation.fact.value,'ACL_SIDE_CONFLICT');
  }
  const present = existing.some(row=>row.provider==='dotascore' && row.provider_record_id===observation.providerRecordId &&
    row.evidence_ref===observation.evidenceRef && row.known_at===null && row.availability_class==='retrospective_fact');
  return {present,observation};
}
