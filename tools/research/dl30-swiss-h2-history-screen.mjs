import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {hasTenFinalHeroes} from './dl30-swiss-h2-retrospective-screen.mjs';

const slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132];
const targetKeys = 'account_id,dire_team,hero_id,map_id,player_slot,radiant_team,series_id,start_time';
const baselineKeys = 'dire_team,hero_id,map_id,player_slot,radiant_team,series_id,series_type,start_time';
const days90Us = 90n * 86400n * 1000000n;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sameAccountKey = (player, account) => player + ':' + account;
const isAccount = value => typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) && BigInt(value) <= 4294967295n;

export function summarizeEarlier(rows, target) {
  const prior = new Set(), recent = new Set(), sameHero = new Set(), observedBefore = new Set();
  for (const row of rows) {
    const start = BigInt(row.started_us), completed = BigInt(row.completed_us);
    if (row.map_id === target.mapId || row.series_id === target.seriesId || start >= completed ||
        start >= target.cutoffUs || completed >= target.cutoffUs) continue;
    prior.add(row.map_id);
    if (start < target.cutoffUs - days90Us) continue;
    recent.add(row.map_id);
    if (row.hero_id === target.heroId) sameHero.add(row.map_id);
    if (row.first_known_receipt_us !== null && BigInt(row.first_known_receipt_us) < target.cutoffUs)
      observedBefore.add(row.map_id);
  }
  return {prior: prior.size, recent: recent.size, sameHero: sameHero.size, observedBefore: observedBefore.size};
}

function slotDataMatches(earlier, current, seriesId) {
  if (!hasTenFinalHeroes(earlier) || !hasTenFinalHeroes(current)) return false;
  const bySlot = new Map(earlier.map(row => [row.player_slot, row]));
  return current.every(row => {
    const pinned = bySlot.get(row.player_slot);
    return row.series_id === seriesId && Number.isSafeInteger(row.start_time) && row.start_time > 0 &&
      [row.radiant_team,row.dire_team].every(id => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id)) &&
      row.radiant_team !== row.dire_team &&
      ['hero_id','series_id','start_time','radiant_team','dire_team'].every(k => pinned?.[k] === row[k]);
  });
}

export function archiveByAccount(proof, input, inputDigest, forbiddenMapIds) {
  assert.equal(proof.inputSha256,inputDigest,'archive_candidate_pointer_mismatch');
  assert(proof.verified && input.localOnly && !proof.targetOutcomesQueried && !proof.scoringPerformed);
  const byMap = new Map(proof.archivedMapChecks.map(map => [map.mapId,map]));
  const inputByMap = Map.groupBy(input.rows,row => row.earlier_map_id);
  assert.equal(byMap.size,proof.archivedMapChecks.length);
  assert.equal(inputByMap.size,byMap.size);
  const proofs = new Map();
  for (const [mapId, rows] of inputByMap) {
    const match = byMap.get(mapId);
    assert(match?.confirmed && match.playerSlotsCompared === 10 && rows.length === match.targetPairs &&
      !forbiddenMapIds.has(mapId) && match.leagueId !== '20635' && ['professional','premium'].includes(match.tier),
    'unconfirmed_earlier_archive_map');
    const start = Date.parse(match.sourceStartAt) / 1000, complete = Date.parse(match.sourceCompletedAt) / 1000;
    assert(Number.isSafeInteger(start) && Number.isSafeInteger(complete) && start < complete);
    assert(rows.every(row => row.earlier_league_id === match.leagueId && row.earlier_start === start &&
      row.earlier_completed === complete && isAccount(row.account_id) && forbiddenMapIds.has(row.target_map)),
    'archive_clock_or_account_mismatch');
    assert.equal(new Set(rows.map(r => r.target_map+'/'+r.account_id)).size,rows.length);
    for (const account of new Set(rows.map(row => row.account_id))) {
      const entries = proofs.get(account) ?? [];
      entries.push({mapId,start,complete});
      proofs.set(account,entries);
    }
  }
  return proofs;
}

export function summarizeTarget({target, pinned, observed, resolutions, history, archived, targetReceipt, eloFloor}) {
  const slotDataVerified = slotDataMatches(pinned, observed, target.seriesId);
  const cutoffSeconds = slotDataVerified ? observed[0].start_time : null;
  const slotRows = new Map(observed.map(row => [row.player_slot,row]));
  const players = slots.map(slot => {
    const row = slotRows.get(slot);
    const account = slotDataVerified && isAccount(row?.account_id) ? row.account_id : null;
    const identity = account ? resolutions.get(account) : null;
    const playerId = identity?.playerId ?? null;
    const historyCounts = account && playerId ? summarizeEarlier(history.get(sameAccountKey(playerId,account)) ?? [],{
      mapId: target.mapId, seriesId: target.seriesId, cutoffUs: BigInt(cutoffSeconds) * 1000000n, heroId: row.hero_id,
    }) : null;
    const hasArchivedRecentEvidence = account !== null && playerId !== null && historyCounts.recent === 0 &&
      (archived.get(account) ?? []).some(row => row.mapId !== target.mapId && row.start >= cutoffSeconds - 90 * 86400 &&
        row.start < row.complete && row.complete < cutoffSeconds);
    return {slot, accountPresent: account !== null, playerId, account, hasArchivedRecentEvidence,
      identity: identity?.status ?? (account ? 'unknown' : 'missing_native_account'), history: historyCounts};
  });
  const tenDistinctAccounts = slotDataVerified && players.every(p => p.accountPresent) &&
    new Set(players.map(p => p.account)).size === 10;
  const tenVerifiedDistinctPlayers = tenDistinctAccounts && players.every(p => p.identity === 'verified') &&
    new Set(players.map(p => p.playerId)).size === 10;
  return {...target, slotDataVerified, targetReceipt, tenDistinctAccounts, tenVerifiedDistinctPlayers,
    allTenAtLeastOneEarlierMap: tenVerifiedDistinctPlayers && players.every(p => p.history.prior >= 1),
    allTenAtLeastFiveEarlierMaps: tenVerifiedDistinctPlayers && players.every(p => p.history.prior >= eloFloor),
    allTenSomeLocal90DayHistory: tenVerifiedDistinctPlayers && players.every(p => p.history.recent >= 1),
    allTenSomeLocalOrArchived90DayHistory: tenVerifiedDistinctPlayers &&
      players.every(p => p.history.recent >= 1 || p.hasArchivedRecentEvidence),
    allTenFiveEarlierAndSome90DayHistory: tenVerifiedDistinctPlayers &&
      players.every(p => p.history.prior >= eloFloor && p.history.recent >= 1),
    allTenLocallyObservedBeforeCutoff: tenVerifiedDistinctPlayers && players.every(p => p.history.observedBefore >= 1),
    zeroObservedSameHeroSlots: tenVerifiedDistinctPlayers ? players.filter(p => p.history.sameHero === 0).length : null,
    players: players.map(({playerId,account,...slot}) => slot)};
}

function summarizeCohort(rows) {
  const group = Map.groupBy(rows,row => row.seriesId);
  const fields = ['slotDataVerified','targetReceipt','tenDistinctAccounts','tenVerifiedDistinctPlayers',
    'allTenAtLeastOneEarlierMap','allTenAtLeastFiveEarlierMaps','allTenSomeLocal90DayHistory','allTenSomeLocalOrArchived90DayHistory',
    'allTenFiveEarlierAndSome90DayHistory','allTenLocallyObservedBeforeCutoff'];
  return {maps: rows.length, series: group.size, criteria: Object.fromEntries(fields.map(field => [field,{
    maps: rows.filter(row => row[field]).length,
    wholeSeries: [...group.values()].filter(series => series.every(row => row[field])).length,
  }]))};
}

async function load(path, pin, schema) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),pin,'pinned_input_changed');
  const data = JSON.parse(bytes);
  assert.equal(data.format,schema);
  return data;
}

async function run([input,output]) {
  assert(input && output,'usage: dl30-swiss-h2-history-screen.mjs TARGET_ACCOUNT_PROJECTION OUTPUT');
  const pins = {cohort:'1325257519717a7cea7db214fd655c2bdeb377ac2d3addf6b6d25c6d929d76d9',
    baseline:'2ab7aeb770eac8aacc1abb322608249c82b36c56b4b091e307117510c4f452c2',
    players:'cde620dacb3b08fe1d934a936cc92fc28a921b42e2a810d3b7d2a6c8382c3007',
    archiveProof:'86362c6c7943dd92bf939d4aa87166eb56950094003675d31a6e273ef3b321e5',
    archiveInput:'4b13f21c5837671538a06ececf7c74c6a387e49fa4c95793c09a7332dcec84cd'};
  const [roster, baseline, cohort, archiveProof, archiveInput, {createDatabase,sql}, {readAccountEvidence}, {resolveIdentity},
    {V1_FEATURE_POLICY}] = await Promise.all([
    load(input,pins.players,'dl30-h2-outcome-free-player-observations-v1'),
    load('.tools/pc2-h2-dl30-swiss-od-projection-20261210.json',pins.baseline,'dl30-h2-outcome-free-slot-observations-v1'),
    load('.tools/pc2-h2-dl30-swiss-retrospective-screen-20261210-r2.json',pins.cohort,'pc2-h2-dl30-swiss-retrospective-screen-v1'),
    load('../../.tools/pc2-h2-dl30-earlier-map-primary-check-20261205.json',pins.archiveProof,'pc2-h2-dl30-earlier-map-primary-check-v1'),
    load('../../.tools/pc2-h2-dl30-earlier-map-candidates-local-20261205.json',pins.archiveInput,'pc2-h2-dl30-earlier-map-candidates-v1'),
    import('../../packages/db/dist/index.js'),import('../../packages/db/dist/identity-repository.js'),
    import('../../packages/db/dist/identity.js'),import('../../packages/prediction/dist/v1-features.js'),
  ]);
  assert.equal(roster.cohortSha256,pins.cohort);
  assert(baseline.rows.every(row => Object.keys(row).sort().join(',') === baselineKeys));
  const eligible = new Set(['no_known_overlap','unresolved_pandascore_binding']);
  const targets = cohort.ledger.filter(s => eligible.has(s.exposure.status)).flatMap(s => s.maps.map(m => ({
    mapId: m.mapId, seriesId: s.openDotaSeriesId, stratum: s.exposure.status,
  })));
  const allSwissIds = cohort.ledger.flatMap(s => s.maps.map(m => m.mapId));
  const archived = archiveByAccount(archiveProof,archiveInput,pins.archiveInput,new Set(allSwissIds));
  const ids = new Set(targets.map(t => t.mapId));
  assert(ids.size === targets.length && targets.length === 140 && allSwissIds.length === 169);
  assert(roster.rows.every(row => ids.has(row.map_id) && Object.keys(row).sort().join(',') === targetKeys),
    'unexpected_target_fields');
  const baselineByMap = Map.groupBy(baseline.rows,row => row.map_id), observedByMap = Map.groupBy(roster.rows,row => row.map_id);
  const accounts = [...new Set(roster.rows.map(r => r.account_id).filter(isAccount))].sort();
  const dbUrl = new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(dbUrl.hostname) && dbUrl.pathname === '/dota_analytics_current');
  const db = createDatabase(dbUrl.href);
  const eloFloor = V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
  assert.equal(eloFloor,5,'unexpected_frozen_elo_floor');
  let audit;
  try {
    audit = await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
      const {rows:[clock]} = await sql`SELECT transaction_timestamp() AS "asOf",
        current_setting('transaction_read_only') AS readonly`.execute(tx);
      assert.equal(clock.readonly,'on');
      const evidence = Map.groupBy(await readAccountEvidence(tx,accounts),row => row.externalAccountId);
      const resolutions = new Map(accounts.map(id => [id,resolveIdentity(evidence.get(id) ?? [],id,null)]));
      const playerIds = [...new Set([...resolutions.values()].flatMap(r => r.playerId === null ? [] : [r.playerId]))];
      const {rows: earlier} = await sql`
        SELECT h.id::text AS map_id, CASE WHEN s.provider='opendota' THEN s.provider_series_id ELSE NULL END AS series_id,
          p.player_id::text AS player_id,p.source_account_id::text AS account_id,p.hero_id,
          (extract(epoch FROM h.started_at)*1000000)::bigint::text AS started_us,
          (extract(epoch FROM h.started_at+make_interval(secs=>h.duration_seconds))*1000000)::bigint::text AS completed_us,
          (extract(epoch FROM ev.first_known_receipt)*1000000)::bigint::text AS first_known_receipt_us
        FROM match_players p JOIN matches h ON p.match_id=h.id LEFT JOIN series s ON h.series_id=s.id
        JOIN LATERAL (
          SELECT count(*) AS receipts,min(greatest(r.known_at,r.fetched_at)) FILTER (WHERE r.known_at IS NOT NULL) AS first_known_receipt
          FROM provider_ingest_receipts r WHERE r.canonical_match_id=h.id AND r.provider='opendota' AND r.status IN ('accepted','partial')
        ) ev ON ev.receipts>0
        WHERE p.player_id=ANY(${playerIds}::bigint[]) AND p.source_account_id=ANY(${accounts}::bigint[])
          AND h.is_pro IS TRUE AND h.ingest_state<>'conflict' AND h.duration_seconds>0
          AND h.radiant_team_id IS NOT NULL AND h.dire_team_id IS NOT NULL
          AND h.league_id IS DISTINCT FROM 20635::bigint AND NOT (h.id=ANY(${allSwissIds}::bigint[]))
          AND h.started_at<'2026-12-09T00:00:00Z'::timestamptz`.execute(tx);
      const {rows: receipts} = await sql`
        SELECT DISTINCT canonical_match_id::text AS map_id FROM provider_ingest_receipts
        WHERE canonical_match_id=ANY(${[...ids]}::bigint[]) AND provider='opendota' AND status IN ('accepted','partial')`.execute(tx);
      const withReceipt = new Set(receipts.map(row => row.map_id));
      const history = Map.groupBy(earlier,row => sameAccountKey(row.player_id,row.account_id));
      const rows = targets.map(target => summarizeTarget({target, pinned:baselineByMap.get(target.mapId) ?? [],
        observed:observedByMap.get(target.mapId) ?? [],resolutions,history,archived,targetReceipt:withReceipt.has(target.mapId),eloFloor}));
      const accountCoverage = Object.fromEntries([...Map.groupBy([...resolutions.values()],r => r.status)]
        .map(([status,values]) => [status,values.length]));
      return {observedAt:clock.asOf.toISOString(),rows,accountCoverage,
        earlierLocalMaps:new Set(earlier.map(r => r.map_id)).size, earlierLocalParticipationRows:earlier.length};
    });
  } finally { await db.destroy(); }
  const strata = Object.fromEntries([...Map.groupBy(audit.rows,r => r.stratum)].map(([key,rows]) => [key,summarizeCohort(rows)]));
  const slotsWithoutLocalHistory = audit.rows.flatMap(row => {
    const source = new Map((observedByMap.get(row.mapId) ?? []).map(providerRow => [providerRow.player_slot,providerRow.account_id]));
    return row.players.filter(p => p.history?.recent === 0)
      .map(p => ({account:source.get(p.slot),coveredInArchive:p.hasArchivedRecentEvidence}));
  });
  const remainingSlots = slotsWithoutLocalHistory.filter(p => !p.coveredInArchive);
  const historyGaps = {localMissingSlots:slotsWithoutLocalHistory.length,
    distinctAccountsWithLocalGaps:new Set(slotsWithoutLocalHistory.map(p => p.account)).size,
    archiveMatchedGapSlots:slotsWithoutLocalHistory.length-remainingSlots.length,
    remainingSlots:remainingSlots.length, remainingAccounts:new Set(remainingSlots.map(p => p.account)).size};
  const report = {format:'pc2-h2-dl30-swiss-history-screen-v1',pc:'ПК 2',database:'dota_analytics_current',
    source:{...pins,playersFetchedAt:roster.fetchedAt,playersResponseSha256:roster.rawResponseSha256},
    modelHistory:{windowDays:90,minimumEarlierProMapsPerPlayer:eloFloor,identity:'current_verified_same_account',
      localHistoryScope:'Earlier pro participation with OpenDota receipt header; includes reconstructed clocks, excludes DL30 league and all 169 Swiss match IDs.',
      caveats:['LOCAL_HISTORY_COUNTS_ARE_NOT_FEATURE_ADMISSION','ARCHIVE_ROWS_DO_NOT_SUPPLEMENT_LOCAL_RECEIPTS',
        'TARGET_RECEIPT_HEADERS_ARE_NOT_RAW_PAYLOAD_REPLAY',
        'COMPLETE_90_DAY_WINDOW_NOT_VERIFIED','NO_CROSS_ACCOUNT_MERGES','ZERO_OBSERVED_IS_NOT_ZERO_EXPERIENCE']},
    stageDenominatorMaps:169,minimumPairedAtDenominator:136,strata, combined:summarizeCohort(audit.rows),historyGaps,...audit,
    targetOutcomesQueried:false,scoringPerformed:false,fullHistoryWindowVerified:false,
    preStartInputSnapshotVerified:false,registryWrite:false,activationAllowed:false};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  const {rows,...summary} = report;
  console.log(JSON.stringify({sha256:sha(bytes),...summary},null,2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await run(process.argv.slice(2));
}
