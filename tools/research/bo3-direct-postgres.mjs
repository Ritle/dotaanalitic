import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { CatalogIdSchema as id } from '../../packages/contracts/dist/catalog.js';
import { Steam32Schema } from '../../packages/contracts/dist/identity.js';
import { sql } from '../../packages/db/dist/index.js';
import { registrySha } from '../../packages/db/dist/v1-registry.js';
import { assessSyntheticJournal } from './bo3-direct-terminal.mjs';
import { directRehearsalScore, readRehearsalEvidence } from './series-forecast-postgres.mjs';

const { z } = createRequire(new URL('../../packages/contracts/package.json', import.meta.url))('zod');
const inventorySchema = z.object({
  format: z.literal('synthetic-direct-edition-v1'), leagueId: id, editionId: id, complete: z.boolean(),
  matches: z.array(z.object({seriesId:id, stageId:id, teamA:id, teamB:id, providerA:id, providerB:id,
    status:z.enum(['played','cancelled','unknown']), bestOf:z.number().int().positive().nullable()}).strict()
    .refine(m => BigInt(m.teamA) < BigInt(m.teamB) && m.providerA !== m.providerB))
}).strict();
const slots = [0,1,2,3,4,128,129,130,131,132];
const observedPlayers = z.object({radiantTeamId:id, direTeamId:id, players:z.array(z.object({
  slot:z.number().int(), accountId:Steam32Schema.refine(a => a !== '4294967295')
}).strict()).length(10)}).strict();

// Only the synthetic result adapter supplies these game-level observations.
// Never borrow missing actual players from the forecast or an edition roster.
function playedFives(game, binding) {
  const parsed = observedPlayers.safeParse(game.syntheticParticipants);
  if (!parsed.success) return null;
  const {radiantTeamId,direTeamId,players} = parsed.data;
  const teams = [binding.providerTeamAId, binding.providerTeamBId];
  if (radiantTeamId === direTeamId || !teams.includes(radiantTeamId) || !teams.includes(direTeamId)) return null;
  const bySlot = new Map(players.map(p => [p.slot,p.accountId]));
  if (!slots.every(s => bySlot.has(s)) || new Set(bySlot.values()).size !== 10) return null;
  const accounts = slots.map(s => bySlot.get(s));
  const radiant = accounts.slice(0,5), dire = accounts.slice(5);
  return radiantTeamId === teams[0] ? {a:radiant,b:dire} : {a:dire,b:radiant};
}

function resultRow(id, receipt, outcome) {
  const fives = outcome.games.map(g => playedFives(g, receipt.binding));
  const [first, ...later] = fives;
  const changed = first && later.some(f => f && ['a','b'].some(side => f[side].some(p => !first[side].includes(p))));
  const target = receipt.calculation.input.target;
  return {seriesId:id, actualStartUs:outcome.actualStartUs,
    verifiedWinnerId:outcome.teamAWon ? target.teamAId : target.teamBId, firstFives:first,
    laterChange:changed ? 'changed' : fives.includes(null) ? 'unknown' : 'same'};
}

export async function assessPostgresRehearsal(db, inventoryText, expectedSha) {
  assert.equal(registrySha(inventoryText), expectedSha, 'inventory digest mismatch');
  const scope = inventorySchema.parse(JSON.parse(inventoryText));
  const members = new Map(scope.matches.map(m => [m.seriesId,m]));
  assert.equal(members.size, scope.matches.length, 'duplicate series in inventory');
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const {rows} = await sql`SELECT match_id::text AS id FROM bo3_rehearsal.forecasts
      WHERE match_id = ANY(${[...members.keys()]}::bigint[])
        OR (receipt_text::jsonb #>> '{observation,match,league,providerLeagueId}' = ${scope.leagueId}
        AND receipt_text::jsonb #>> '{observation,match,eventSeries,providerEventSeriesId}' = ${scope.editionId})
      ORDER BY match_id`.execute(tx);
    const journal = [], results = [], evidence = [];
    for (const {id} of rows) {
      const {receipt, committedUs, scheduledUs, outcome, timing} = await readRehearsalEvidence(tx,id);
      const {calculation,binding,observation,directBo3} = receipt;
      const {target,scenario} = calculation.input;
      assert(receipt.format === 'bo3-pg-rehearsal-v1' && calculation.syntheticOnly && target.provider === 'synthetic');
      assert.equal(target.seriesId,id);
      assert.notEqual(timing,'DATABASE_CLOCK_CONFLICT');
      if (directBo3 !== undefined) assert.deepEqual(directBo3, directRehearsalScore(calculation.features));
      const member = members.get(id);
      const match = observation.match;
      const bindingVerified = !!member && match.league.providerLeagueId === scope.leagueId &&
        match.eventSeries.providerEventSeriesId === scope.editionId && match.tournament.providerTournamentId === member.stageId &&
        binding.providerTeamAId === member.providerA && binding.providerTeamBId === member.providerB &&
        target.teamAId === member.teamA && target.teamBId === member.teamB;
      // In this immutable rehearsal schema the match ID is also the journal primary key.
      journal.push({id, seriesId:id, editionId:target.editionId, teamA:target.teamAId, teamB:target.teamBId,
        bindingVerified, cutoffUs:scenario.cutoffAtUs, committedUs, scheduledUs, direct:directBo3?.probability ?? null,
        eloDifference:directBo3 ? calculation.features.features?.eloDifference ?? null : null,
        fives:{a:scenario.teamA.map(p=>p.accountId), b:scenario.teamB.map(p=>p.accountId)}});
      if (outcome && bindingVerified) results.push(resultRow(id,receipt,outcome));
      evidence.push({seriesId:id, timing, committedUs, actualStartUs:outcome?.actualStartUs ?? null,
        candidateRecorded:directBo3 !== undefined});
    }
    const inventory = scope.matches.map(({seriesId,teamA,teamB,bestOf,status}) =>
      ({seriesId,editionId:scope.editionId,teamA,teamB,bestOf,status}));
    // A result can reveal a missing inventory member even when nobody issued a forecast.
    const {rows:unlistedResults} = await sql`SELECT provider_match_id::text AS id FROM (
      SELECT DISTINCT ON (provider_match_id) provider_match_id,observation_text::jsonb AS observation
      FROM journal_provider_result_receipts WHERE NOT (provider_match_id = ANY(${[...members.keys()]}::bigint[]))
      ORDER BY provider_match_id,id DESC
    ) latest WHERE observation #>> '{source,adapterVersion}'='synthetic-bo3-result-test'
      AND observation #>> '{data,league_id}'=${scope.leagueId} AND observation #>> '{data,serie_id}'=${scope.editionId}
      ORDER BY provider_match_id`.execute(tx);
    const report = assessSyntheticJournal({format:'synthetic-direct-bo3-journal-v1',
      inventoryComplete:scope.complete && unlistedResults.length===0, inventory, journal, results});
    return {inventorySha256:expectedSha, evidence, results, unlistedResultIds:unlistedResults.map(r=>r.id), report};
  });
}
