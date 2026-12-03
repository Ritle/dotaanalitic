import assert from 'node:assert/strict';
import {readSnapshot} from './bo5-first-map-timing.mjs';

const [page, edition, ...extra] = process.argv.slice(2);
assert([page, edition].every(id => /^[1-9]\d*$/.test(id)) && !extra.length,
  'Expected a first-page schedule observation ID and a PandaScore edition ID');

const report = await readSnapshot(process.env.DATABASE_URL, async db => {
  const {rows} = await db.query(`
    SELECT b.provider_match_id AS meeting, b.observed_at AS cutoff, s.side->>'providerTeamId' AS team,
      (s.side->>'playersWithHistory')::int AS "recordedSelected",
      (s.side->>'playersWithConfirmedAccountHistory')::int AS "recordedConfirmed",
      d.provider_player_id AS player, member->>'name' AS name, d.selected_account AS "selectedAccount",
      d.confirmed_accounts AS accounts, d.selected_maps AS "selectedMaps", d.group_maps AS "confirmedMaps"
    FROM bo3_readiness_observations b
    LEFT JOIN LATERAL jsonb_array_elements(b.opponents) WITH ORDINALITY AS s(side,pos) ON true
    LEFT JOIN LATERAL bo3_confirmed_account_history(b.opponents,b.observed_at) d
      ON d.team_id=s.side->>'providerTeamId'
    LEFT JOIN upcoming_source_observations r ON r.id=(s.side->>'rosterObservationId')::bigint
    LEFT JOIN LATERAL (
      SELECT player AS member FROM jsonb_array_elements(r.snapshot_text::jsonb->'data') team
      CROSS JOIN LATERAL jsonb_array_elements(team->'players') player
      WHERE team->>'providerTeamId'=d.team_id AND player->>'providerPlayerId'=d.provider_player_id LIMIT 1
    ) roster ON true
    WHERE b.schedule_observation_id=$1 AND b.provider_edition_id=$2
    ORDER BY b.provider_match_id,s.pos,d.provider_player_id`, [page, edition]);
  assert(rows.length, 'No BO3 observations for this page and edition');
  function coverage(row) {
    if (!row.player) return 'lineup_unavailable';
    if (row.confirmedMaps === null) return 'overlapping_accounts';
    if (row.selectedMaps > 0) return 'selected_account';
    if (row.confirmedMaps > 0) return 'additional_account_only';
    return 'no_maps';
  }
  return {format:'bo3-account-history-review-v1', scheduleObservation:page, edition,
    basis:'local_reconstruction_as_of_observation', rows:rows.map(row => ({...row,coverage:coverage(row)}))};
});
console.log(JSON.stringify(report,null,2));
