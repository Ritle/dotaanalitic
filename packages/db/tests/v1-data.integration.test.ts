import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { testDatabase } from '../../../tests/helpers/postgres.js';
import { sql, IdentityRepository, appendAccountEvidenceInTransaction, observeLocalAccountEvidence, readAccountEvidence } from '../src/index.js';
import { V1DataRepository } from '../src/v1-data-repository.js';
import { verifyV1Data } from '../src/v1-data.js';
import { verifyV1ReleaseInventory, prepareReleaseHistory } from '../src/v1-release-inventory.js';
import { OpenDotaClient, IngestionService } from '../../ingestion/src/index.js';
import { date, sourceTime } from './research-elo-fixtures.js';
import { v1Fixture } from './v1-data-fixtures.js';
let database: Awaited<ReturnType<typeof testDatabase>>;
const request = v1Fixture().request, code = v1Fixture().code;
const read = () => new V1DataRepository(database.db, true).export(request, code);
const releaseWindow = { fromAt: request.fromAt, toAt: request.toAt, snapshotAt: request.snapshotAt, maxMaps: request.maxMaps };
beforeAll(async () => {
  database = await testDatabase();
  await sql`INSERT INTO teams(id,name,opendota_team_id) VALUES (11,'Synthetic A',111),(22,'Synthetic B',222)`.execute(database.db);
  const identity = new IdentityRepository(database.db);
  for (let i = 0; i < 10; i++) {
    await sql`INSERT INTO players(id,nickname) VALUES (${String(i + 101)},'Synthetic research player')`.execute(database.db);
    await identity.appendAccountEvidence({ playerId: String(i + 101), externalAccountId: String(i + 10001), provider: 'opendota',
      status: 'verified', eventAt: null, knownAt: sourceTime, fetchedAt: sourceTime, source: 'synthetic-only', evidenceRef: 'synthetic:e0' });
  }
  for (let n = 1; n <= 6; n++) {
    const series = (await sql<{ id: string }>`INSERT INTO series(team_a_id,team_b_id,provider,provider_series_id)
      VALUES (11,22,'opendota',${String(n)}) RETURNING id`.execute(database.db)).rows[0]!.id;
    const payload = { match_id: String(9007199254760000n + BigInt(n)), start_time: Date.parse(date(n)) / 1000,
      duration: 1800, radiant_win: n % 3 !== 2, radiant_team_id: 111, dire_team_id: 222, leagueid: 77, series_id: n,
      players: Array.from({ length: 10 }, (_, i) => ({ player_slot: i < 5 ? i : i + 123, hero_id: i + 1, account_id: i + 10001 })) };
    let clock = Date.parse(sourceTime);
    const client = new OpenDotaClient({}, { now: () => clock, sleep: async ms => { clock += ms; }, fetch: async url => new Response(JSON.stringify(
      url.pathname === '/api/heroes' ? Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: `synthetic_${i}`, localized_name: `Synthetic ${i}` })) :
        url.pathname === '/api/leagues' ? [{ leagueid: 77, name: 'Synthetic league', tier: 'professional' }] : payload)) });
    await new IngestionService(database.db, client).ingest(payload.match_id);
    await sql`UPDATE matches SET series_id=${series},data_revision=data_revision+1 WHERE id=${payload.match_id}`.execute(database.db);
  }
  // The ten synthetic baseline proofs have now been independently witnessed by this database.
  const clock = await sql<{ cutoff: Date }>`SELECT clock_timestamp() AS cutoff`.execute(database.db);
  releaseWindow.snapshotAt = request.snapshotAt = clock.rows[0]!.cutoff.toISOString();
}, 30000);
afterAll(async () => { await database?.close(); }, 30000);
async function counts() {
  return (await sql`SELECT (SELECT count(*) FROM matches) AS maps,(SELECT count(*) FROM match_field_observations) AS facts,
    (SELECT count(*) FROM provider_ingest_receipts) AS receipts,(SELECT count(*) FROM training_dataset_versions) AS datasets,
    (SELECT count(*) FROM prediction_model_versions) AS models,(SELECT revision FROM identity_registry_state WHERE singleton) AS identity_revision`.execute(database.db)).rows;
}

it('exports six maps with no patch registry or pre-known roster, freezes clocks and performs no DB writes', async () => {
  const before = await counts(), first = await read(), second = await read();
  expect(first.report).toMatchObject({ status: 'prepared', summary: { eligibleMaps: 6, mapsWithAllPlayersHistory: 5 },
    trainingReady: false, deployable: false, evaluation: 'not_performed' });
  expect(first.source.candidates.flatMap(m => m.facts).some(f => f.knownAtUs === null)).toBe(true);
  expect(first.source.identities.every(i => i.knownAt === sourceTime)).toBe(true);
  expect(first).toEqual(second); expect(verifyV1Data(first)).toEqual(first);
  expect(await counts()).toEqual(before);
});
it('freezes generic release inventory with native metadata in a read-only repeatable snapshot', async () => {
  const before = await counts(), repo = new V1DataRepository(database.db, true);
  const first = await repo.exportReleaseInventory(releaseWindow, code);
  expect(first).toEqual(await repo.exportReleaseInventory(releaseWindow, code));
  expect(verifyV1ReleaseInventory(first)).toEqual(first);
  expect(first.source.request).toEqual(releaseWindow);
  expect(first.metadata).toHaveLength(6);
  expect(first.metadata.every(m => m.leagueId === '77' && m.radiantProviderTeamId === '111' && m.direProviderTeamId === '222')).toBe(true);
  expect(prepareReleaseHistory(first).history.maps).toHaveLength(6);
  expect(await counts()).toEqual(before);
});
it('enforces release inventory limits, snapshot clock and production synthetic guard', async () => {
  const repo = new V1DataRepository(database.db, true);
  await expect(repo.exportReleaseInventory({ ...releaseWindow, maxMaps: 1 }, code)).rejects.toThrow('v1_inventory_limit');
  await expect(repo.exportReleaseInventory({ ...releaseWindow, snapshotAt: '2999-01-01T00:00:00.000Z' }, code)).rejects.toThrow('v1_snapshot_in_future');
  await expect(new V1DataRepository(database.db).exportReleaseInventory(releaseWindow, code)).rejects.toThrow('v1_synthetic_evidence_forbidden');
});
it('source disagreement excludes a map and leaves its previous export intact', async () => {
  const frozen = await read(), bytes = JSON.stringify(frozen), id = frozen.source.candidates[0]!.matchId;
  await sql`UPDATE matches SET radiant_win=NOT radiant_win WHERE id=${id}`.execute(database.db);
  try {
    const changed = await read();
    expect(changed.report.assessments[0]!.reasons).toContain('OUTCOME_NO_MATCHING_VERIFIED_RECEIPT_AT_SNAPSHOT');
    expect(JSON.stringify(frozen)).toBe(bytes);
  } finally { await sql`UPDATE matches SET radiant_win=NOT radiant_win WHERE id=${id}`.execute(database.db); }
});
it('rejects canonical player corruption against the verified source receipt', async () => {
  const id = '9007199254760001';
  await sql`UPDATE match_players SET source_account_id='10002' WHERE match_id=${id} AND player_slot=0`.execute(database.db);
  try { expect((await read()).report.assessments[0]!.reasons).toContain('ROSTER_RECEIPT_MISMATCH'); }
  finally { await sql`UPDATE match_players SET source_account_id='10001' WHERE match_id=${id} AND player_slot=0`.execute(database.db); }
});
it('rejects oversized inventories and future snapshots; late imports are not known earlier', async () => {
  const repo = new V1DataRepository(database.db, true);
  await expect(repo.export({ ...request, maxMaps: 1 }, code)).rejects.toThrow('v1_inventory_limit');
  await expect(repo.export({ ...request, snapshotAt: '2999-01-01T00:00:00.000Z' }, code)).rejects.toThrow('v1_snapshot_in_future');
  const earlier = await repo.export({ ...request, snapshotAt: '2025-01-01T00:00:00.000Z' }, code);
  expect(earlier.report).toMatchObject({ status: 'unavailable', summary: { eligibleMaps: 0 } });
});
it('retains out-of-window siblings for whole-series exclusion and blocks synthetic production capture', async () => {
  const original = await read(), first = original.source.candidates[0]!, second = original.source.candidates[1]!;
  await sql`UPDATE series SET provider_series_id='1' WHERE id=${second.seriesId}`.execute(database.db);
  try {
    const result = await new V1DataRepository(database.db, true).export({ ...request, fromAt: '2024-01-02T00:00:00.000Z' }, code);
    expect(result.report.assessments.find(m => m.matchId === second.matchId)!.reasons).toContain('SERIES_OUTSIDE_WINDOW');
    expect(result.report.assessments.find(m => m.matchId === first.matchId)!.selected).toBe(false);
  } finally { await sql`UPDATE series SET provider_series_id='2' WHERE id=${second.seriesId}`.execute(database.db); }
  await expect(new V1DataRepository(database.db).export(request, code)).rejects.toThrow('v1_synthetic_evidence_forbidden');
});

describe('DATA-01: availability of a legacy account confirmation in the runtime inventory', () => {
  const observed = '2026-10-29T00:00:00.000Z';
  let verified: string;
  let observationId: string;
  async function proofAt(snapshotAt: string) {
    const inventory = await new V1DataRepository(database.db, true)
      .exportReleaseInventory({ ...releaseWindow, snapshotAt }, code);
    return prepareReleaseHistory(inventory).history.identities.find(row => row.observationId === observationId);
  }

  beforeAll(async () => {
    verified = releaseWindow.snapshotAt;
    const inserted = await sql<{ id: string }>`INSERT INTO player_external_accounts
      (player_id,provider,external_account_id,link_status,evidence_ref,observed_at,verified_at)
      VALUES (101,'stratz','10001','verified','synthetic:late-confirmation',${observed},${verified})
      RETURNING id::text`.execute(database.db);
    observationId = 'legacy:' + inserted.rows[0]!.id;
  });

  it('excludes the legacy confirmation before observation and just before verification', async () => {
    expect(await proofAt('2026-10-28T23:59:59.999Z')).toBeUndefined();
    expect(await proofAt(new Date(Date.parse(verified) - 1).toISOString())).toBeUndefined();
  });

  it('includes the proof at verification and later with its original observation clock', async () => {
    const proof = await proofAt(verified);
    expect(proof).toMatchObject({ status: 'verified', fetchedAt: observed, knownAt: null, eventAt: null });
    expect(await proofAt(new Date(Date.parse(verified) + 1).toISOString())).toEqual(proof);
  });

  it('applies a conflicting confirmation only after its sub-millisecond boundary and replays the earlier inventory', async () => {
    const repo = new V1DataRepository(database.db, true);
    await sql`INSERT INTO player_external_accounts
      (player_id,provider,external_account_id,link_status,evidence_ref,observed_at,verified_at)
      VALUES (101,'stratz','10002','verified','synthetic:late-conflict',${observed},${verified}::timestamptz + interval '1 microsecond')`.execute(database.db);
    const earlier = await repo.exportReleaseInventory({ ...releaseWindow, snapshotAt: verified }, code);
    expect(prepareReleaseHistory(earlier).history.maps).toHaveLength(6);
    const later = await repo.exportReleaseInventory({ ...releaseWindow, snapshotAt: new Date(Date.parse(verified) + 1).toISOString() }, code);
    const replay = prepareReleaseHistory(later);
    expect(replay.history.maps).toHaveLength(0);
    expect(replay.assessments).toHaveLength(6);
    for (const map of replay.assessments) expect(map.reasons).toContain('IDENTITY_CONFLICT');
    expect(verifyV1ReleaseInventory(earlier)).toEqual(earlier);
  });
});

describe('DATA-01: importing a proof after the V1 inventory cutoff', () => {
  let original: Awaited<ReturnType<V1DataRepository['exportReleaseInventory']>>;
  let repeatedMapIds: string[];

  beforeAll(async () => {
    const repo = new V1DataRepository(database.db, true);
    original = await repo.exportReleaseInventory(releaseWindow, code);
    const clock = await sql<{ after_cutoff: boolean }>`SELECT clock_timestamp() > ${releaseWindow.snapshotAt}::timestamptz AS after_cutoff`.execute(database.db);
    expect(clock.rows[0]!.after_cutoff).toBe(true);
    await new IdentityRepository(database.db).appendAccountEvidence({
      playerId: '101', externalAccountId: '10008', provider: 'stratz', status: 'verified',
      knownAt: sourceTime, fetchedAt: sourceTime, eventAt: null,
      source: 'synthetic-only', evidenceRef: 'synthetic:transferred-conflicting-proof'
    });
    const repeated = await repo.exportReleaseInventory(releaseWindow, code);
    repeatedMapIds = prepareReleaseHistory(repeated).history.maps.map(m => m.matchId);
  });

  it('can replay the original six maps from the frozen source after import', () => {
    expect(verifyV1ReleaseInventory(original)).toEqual(original);
    expect(prepareReleaseHistory(original).history.maps).toHaveLength(6);
  });

  it('keeps the same eligible maps when querying the old cutoff after import', () => {
    expect(repeatedMapIds).toEqual(prepareReleaseHistory(original).history.maps.map(m => m.matchId));
  });

  it('witnesses an external transaction only after commit and protects the first local receipt', async () => {
    const account = '99881';
    const { proofId, duringImport } = await database.db.transaction().execute(async tx => {
      const { observationId } = await appendAccountEvidenceInTransaction(tx, {
        playerId: '101', externalAccountId: account, provider: 'stratz', status: 'verified',
        knownAt: sourceTime, fetchedAt: sourceTime, eventAt: null, source: 'synthetic-only', evidenceRef: 'synthetic:open-import'
      });
      const proofId = observationId.slice('proof:'.length);
      await sql`SAVEPOINT self_witness`.execute(tx);
      await expect(sql`INSERT INTO account_evidence_local_receipts(evidence_id) VALUES (${proofId})`.execute(tx))
        .rejects.toThrow('account_evidence_not_yet_committed');
      await sql`ROLLBACK TO SAVEPOINT self_witness`.execute(tx);
      await observeLocalAccountEvidence(database.db);
      const clock = await sql<{ t: Date }>`SELECT clock_timestamp() AS t`.execute(tx);
      return { proofId, duringImport: clock.rows[0]!.t.toISOString() };
    });
    expect(await readAccountEvidence(database.db, [account], duringImport)).toEqual([]);
    // Both user-supplied receipt fields must be replaced with this database's own observations.
    await sql`INSERT INTO account_evidence_local_receipts(evidence_id, database_key, observed_at)
      VALUES (${proofId}, 'foreign-database', ${sourceTime})`.execute(database.db);
    const receipts = async () => (await sql<{ local: boolean; at: string; before: string }>`
      SELECT database_key=account_evidence_database_key() AS local,
        to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        to_char((observed_at-interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS before
      FROM account_evidence_local_receipts WHERE evidence_id=${proofId}`.execute(database.db)).rows;
    const first = await receipts();
    expect(first).toHaveLength(1);
    expect(first[0]!.local).toBe(true);
    await Promise.all([observeLocalAccountEvidence(database.db), observeLocalAccountEvidence(database.db)]);
    expect(await receipts()).toEqual(first);
    expect(await readAccountEvidence(database.db, [account], duringImport)).toEqual([]);
    expect(await readAccountEvidence(database.db, [account], first[0]!.before)).toEqual([]);
    expect(await readAccountEvidence(database.db, [account], first[0]!.at)).toMatchObject([{ fetchedAt: sourceTime }]);
  });
});
