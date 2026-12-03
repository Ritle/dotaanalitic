import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readSnapshot} from './bo5-first-map-timing.mjs';

// Replay a particular pre-start checkpoint, including the last empty page.
// The twelve fixtures are the original Dec 3 cohort from the pinned baseline.
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const iso = date => date.toISOString();
const [lastPage,...extra] = process.argv.slice(2);
assert(/^[1-9]\d*$/.test(lastPage) && !extra.length, 'Expected a closing schedule observation ID');
const report = await readSnapshot(process.env.DATABASE_URL, async db => {
  const {rows:pages} = await db.query(`SELECT id,cache_key,recorded_at,source_fetched_at,snapshot_text,snapshot_sha256
    FROM upcoming_source_observations WHERE cache_key='schedule' AND id BETWEEN 158 AND $1 ORDER BY recorded_at,id`,[lastPage]);
  function unpack(row) {
    assert(row && sha(row.snapshot_text) === row.snapshot_sha256, 'Snapshot digest differs');
    return JSON.parse(row.snapshot_text).data;
  }
  const first = pages[0], last = pages.at(-1);
  assert(first?.id === '158' && last?.id === lastPage);
  assert.equal(first.snapshot_sha256,'51508b4f8b1969ff3300716d29a7a624900128c25ec40e0a93d38577c9cfeb25','Unexpected baseline schedule');
  const targets = unpack(first).filter(m => m.tournament.providerTournamentId === '22545' &&
    m.eventSeries.providerEventSeriesId === '11243' && m.seriesBestOf === 3 && m.scheduledAt?.startsWith('2026-12-03'));
  const ids = targets.map(m=>m.providerMatchId);
  assert(ids.length === 12 && new Set(ids).size === 12 && targets.every(m=>!m.opponents.length));
  const {rows:observations} = await db.query(`SELECT schedule_observation_id AS page, provider_match_id AS meeting,
    observed_at, scheduled_at, opponents FROM bo3_readiness_observations
    WHERE provider_edition_id=11243 AND provider_tournament_id=22545 AND provider_match_id=ANY($1::bigint[])
      AND schedule_observation_id=ANY($2::bigint[]) ORDER BY observed_at,id`,[ids,pages.map(p=>p.id)]);
  const byPage = Map.groupBy(observations,o=>o.page);
  const states = [];
  for (const page of pages) {
    const fixtures = unpack(page).filter(m=>ids.includes(m.providerMatchId));
    const rows = byPage.get(page.id) ?? [];
    if (!fixtures.length) { assert.equal(rows.length,0); continue; }
    assert.equal(new Set(fixtures.map(m=>m.providerMatchId)).size,12,'Partial or duplicate cohort on schedule page');
    assert(fixtures.length === 12 && rows.length === 12 && new Set(rows.map(r=>r.meeting)).size === 12);
    for (const row of rows) {
      const m = fixtures.find(f=>f.providerMatchId===row.meeting);
      assert(m && m.seriesBestOf===3 && m.status==='not_started' && m.tournament.providerTournamentId==='22545' &&
        m.eventSeries.providerEventSeriesId==='11243' && m.scheduledAt===iso(row.scheduled_at) &&
        iso(page.recorded_at)===iso(row.observed_at) && page.source_fetched_at<=page.recorded_at && row.observed_at<row.scheduled_at);
      assert.deepEqual(row.opponents.map(t=>t.providerTeamId).sort(),m.opponents.map(t=>t.providerTeamId).sort());
    }
    states.push({page,rows});
  }
  const at = states.findIndex(s=>s.rows.some(r=>r.opponents.length));
  assert(at>0 && states.at(-1).page.id===lastPage,'Missing before/after observations');
  const previous = states[at-1], paired = states[at];
  const sides = paired.rows.flatMap(r=>r.opponents);
  assert(sides.length===24 && new Set(sides.map(s=>s.providerTeamId)).size===24 && sides.every(s=>s.rosterAvailable && s.lineupReady));
  const {rows:bindings} = await db.query(`SELECT id,provider_team_id,recorded_at,revision,binding FROM expected_roster_catalogue_bindings
    WHERE id=ANY($1::bigint[])`,[sides.map(s=>s.bindingId)]);
  const {rows:rosters} = await db.query(`SELECT id,cache_key,recorded_at,source_fetched_at,snapshot_sha256,snapshot_text
    FROM upcoming_source_observations WHERE cache_key='tournament:22545' AND id=ANY($1::bigint[]) ORDER BY recorded_at`,
    [[...new Set(states.slice(at).flatMap(s=>s.rows.flatMap(r=>r.opponents.map(t=>t.rosterObservationId))))]]);
  const registrations = new Map(rosters.map(r=>[r.id,unpack(r)]));
  function members(side,observed) {
    const binding = bindings.find(b=>b.id===side.bindingId);
    const roster = rosters.find(r=>r.id===side.rosterObservationId);
    const team = registrations.get(roster?.id)?.find(t=>t.providerTeamId===side.providerTeamId);
    assert(team && binding?.provider_team_id===side.providerTeamId && binding.recorded_at<observed && roster.recorded_at<observed);
    assert(Number.isInteger(side.playersWithHistory) && side.playersWithHistory>=0 && side.playersWithHistory<=5);
    const players = binding.binding.players.map(p=>{
      const registered = team.players.filter(m=>m.providerPlayerId===p.providerPlayerId);
      assert(registered.length===1 && p.identityStatus==='verified' && registered[0].name);
      return {id:p.providerPlayerId,name:registered[0].name,accountId:p.accountId};
    });
    assert(players.length===5 && ['id','accountId'].every(k=>new Set(players.map(p=>p[k])).size===5));
    return {id:side.providerTeamId,name:team.name,bindingId:binding.id,revision:binding.revision,
      selectedAt:iso(binding.recorded_at),playersWithHistory:side.playersWithHistory,players};
  }
  const meetings = paired.rows.map(r=>{
    assert(r.opponents.length===2);
    const teams = r.opponents.map(t=>members(t,r.observed_at));
    for(const state of states.slice(at+1)){
      const later = state.rows.find(o=>o.meeting===r.meeting);
      assert(iso(later.scheduled_at)===iso(r.scheduled_at) && later.opponents.every(t=>t.rosterAvailable&&t.lineupReady));
      assert.deepEqual(later.opponents.map(t=>t.providerTeamId).sort(),teams.map(t=>t.id).sort(),'Changed pair');
      for(const side of later.opponents)assert.deepEqual(members(side,later.observed_at),teams.find(t=>t.id===side.providerTeamId),'Changed five or history coverage');
    }
    return {id:r.meeting,scheduledAt:iso(r.scheduled_at),teams};
  });
  const accounts=meetings.flatMap(m=>m.teams.flatMap(t=>t.players.map(p=>p.accountId)));
  assert.equal(new Set(accounts).size,120,'Overlapping selections');
  const receipt=p=>({id:p.id,recordedAt:iso(p.recorded_at),fetchedAt:iso(p.source_fetched_at),sha256:p.snapshot_sha256});
  return {format:'dl30-round2-first-pairing-review-v1',edition:'11243',stage:'22545',basis:'owner_selected_before_scheduled_start',
    baseline:receipt(first),lastEmpty:receipt(previous.page),firstPaired:receipt(paired.page),latest:receipt(last),
    checkedPages:states.length,rosters:rosters.map(receipt),meetings};
});
console.log(JSON.stringify(report,null,2));
