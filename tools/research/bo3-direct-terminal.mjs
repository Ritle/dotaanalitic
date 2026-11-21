import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CatalogIdSchema as id } from '../../packages/contracts/dist/catalog.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { seriesCandidateProbability } from '../../packages/prediction/dist/series/candidate.js';
import { compare } from './bo3-gap-comparison.mjs';
import { syntheticJournal } from '../../tests/fixtures/bo3-direct-terminal.mjs';

const { z } = createRequire(new URL('../../packages/contracts/package.json', import.meta.url))('zod');
const us = z.string().regex(/^(0|[1-9]\d{0,17})$/);
const side = z.array(id).length(5);
const fives = z.object({ a: side, b: side }).strict().refine(f => new Set([...f.a, ...f.b]).size === 10);
const binding = { seriesId: id, editionId: id, teamA: id, teamB: id };
const journalSchema = z.object({
  format: z.literal('synthetic-direct-bo3-journal-v1'), inventoryComplete: z.boolean(),
  inventory: z.array(z.object({ ...binding, bestOf: z.number().int().positive().nullable(),
    status: z.enum(['played','cancelled','unknown']) }).strict().refine(r => BigInt(r.teamA) < BigInt(r.teamB))),
  journal: z.array(z.object({ ...binding, id, cutoffUs: us, committedUs: us.nullable(), scheduledUs: us,
    eloDifference: z.number().nullable(), direct: z.number().min(0).max(1).nullable(), fives: fives.nullable(),
    bindingVerified: z.boolean().optional() }).strict()
    .refine(r => r.direct === (r.eloDifference === null ? null : eloLink(r.eloDifference)), 'issued score mismatch')
    .refine(r => r.direct === null || r.fives !== null, 'issued score without both fives')),
  results: z.array(z.object({ seriesId: id, actualStartUs: us.nullable(), verifiedWinnerId: id.nullable(),
    firstFives: fives.nullable(), laterChange: z.enum(['same','changed','unknown']) }).strict())
}).strict();

const numericOrder = (a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
const sameFives = (a, b) => ['a', 'b'].every(side => a[side].every(player => b[side].includes(player)));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const rulesPath = new URL('./series-validation-policy.json', import.meta.url);
const protocol = await readFile(new URL('./bo3-direct-prospective-policy.json', import.meta.url));
assert.equal(digest(protocol), '86ead7f8fabac1fd123507bde200d58f9ebf1c3ae6b09f8c548bf55774cf2fa6');
const rulesBytes = await readFile(rulesPath);
assert.equal(digest(rulesBytes), JSON.parse(protocol).sourcePolicies.quality.sha256);
const rules = JSON.parse(rulesBytes).evaluation;

function attemptReason(row, match, result) {
  if (row.bindingVerified === false || row.editionId !== match.editionId || row.teamA !== match.teamA || row.teamB !== match.teamB) return 'BINDING_MISMATCH';
  if (row.direct === null) return 'FORECAST_UNAVAILABLE';
  if (row.committedUs === null) return 'NO_COMMIT_WITNESS';
  if (BigInt(row.cutoffUs) > BigInt(row.committedUs)) return 'CUTOFF_AFTER_ISSUE';
  if (BigInt(row.committedUs) >= BigInt(row.scheduledUs)) return 'NOT_BEFORE_SCHEDULE';
  if (!result?.actualStartUs) return 'FIRST_START_UNKNOWN';
  if (BigInt(row.committedUs) >= BigInt(result.actualStartUs)) return 'NOT_BEFORE_FIRST_MAP';
  return null;
}

// Paired resampling of whole series. All three forecasts use the same draw.
function pairedBounds(rows) {
  const { seed, pairedDraws, upperQuantile } = rules.bootstrap;
  let state = seed >>> 0;
  function index() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ state >>> 15, state | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * rows.length);
  }
  const values = rows.map(({direct, iid, teamAWon}) => {
    const y = Number(teamAWon);
    const brier = p => (p - y) ** 2;
    const loss = p => {
      const clipped = Math.max(rules.probabilityClip, Math.min(1 - rules.probabilityClip, p));
      return teamAWon ? -Math.log(clipped) : -Math.log1p(-clipped);
    };
    return { bin: rules.bins.slice(1).findIndex(end => direct < end || end === 1), gap: direct - y,
      differences: [brier(direct) - brier(0.5), loss(direct) - loss(0.5), brier(direct) - brier(iid), loss(direct) - loss(iid)] };
  });
  const distributions = Array.from({length: 5}, () => []);
  for (let i = 0; i < pairedDraws; i++) {
    const sums = [0,0,0,0], gaps = Array(rules.bins.length - 1).fill(0);
    for (let j = 0; j < rows.length; j++) {
      const row = values[index()];
      row.differences.forEach((delta, k) => { sums[k] += delta; });
      gaps[row.bin] += row.gap;
    }
    sums.push(gaps.reduce((sum, gap) => sum + Math.abs(gap), 0));
    sums.forEach((v, k) => distributions[k].push(v / rows.length));
  }
  const [constantBrier, constantLogLoss, iidBrier, iidLogLoss, ece] = distributions.map(samples => {
    samples.sort((a,b) => a-b);
    const rank = (samples.length - 1) * upperQuantile, lower = Math.floor(rank);
    return samples[lower] + (rank - lower) * (samples[Math.ceil(rank)] - samples[lower]);
  });
  return { constantBrier, constantLogLoss, iidBrier, iidLogLoss, ece };
}

function scores(rows, baseline) {
  return compare(rows.map(r => ({teamAWon: r.teamAWon, before: r[baseline], after: r.direct})));
}

function terminal(rows, coverage) {
  const { before: constant, after: direct } = scores(rows, 'constant');
  const iid = scores(rows, 'iid').before;
  const upper = rows.length ? pairedBounds(rows) : null;
  const middle = Math.floor(rows.length / 2);
  const halves = [rows.slice(0,middle), rows.slice(middle)].map(part => {
    const {delta} = scores(part, 'constant');
    return { n: part.length, brierDelta: delta.brier, logLossDelta: delta.logLoss };
  });
  const checks = {
    sample: rows.length >= rules.minimumSeriesPerFormat,
    editions: new Set(rows.map(r => r.editionId)).size >= rules.minimumEventsPerFormat,
    coverage: coverage !== null && coverage >= rules.minimumCoverage,
    brier: direct.n > 0 && direct.brier <= rules.maximumBrier,
    logLoss: direct.n > 0 && direct.logLoss <= rules.maximumLogLoss,
    bias: direct.n > 0 && direct.absoluteMeanBias <= rules.maximumMeanProbabilityBias,
    calibration: direct.n > 0 && direct.ece <= rules.maximumEce && upper.ece <= rules.maximumEceUpper95,
    againstConstant: !!upper && upper.constantBrier < 0 && upper.constantLogLoss < 0,
    againstIid: !!upper && upper.iidBrier <= 0.01 && upper.iidLogLoss <= 0.01,
    stability: halves.every(h => h.n >= 50 && h.brierDelta <= 0.02 && h.logLossDelta <= 0.04)
  };
  return { checks, passed: Object.values(checks).every(Boolean), direct, iid, constant, upper, halves };
}

export function assessSyntheticJournal(raw) {
  const {inventory, inventoryComplete, results, journal} = journalSchema.parse(raw);
  const unique = (items, key) => assert.equal(new Set(items.map(r => r[key])).size, items.length, 'duplicate ' + key);
  unique(inventory, 'seriesId'); unique(results, 'seriesId'); unique(journal, 'id');
  const matches = new Set(inventory.map(r => r.seriesId));
  const unlisted = [...new Set([...journal,...results].map(r => r.seriesId).filter(id => !matches.has(id)))].sort(numericOrder);
  const byId = new Map(results.map(r => [r.seriesId, r]));
  const outside = [], unresolved = [], played = [], allIssued = [], primary = [];
  for (const match of inventory.sort((a,b) => numericOrder(a.seriesId,b.seriesId))) {
    const { seriesId, editionId } = match;
    if (match.status === 'cancelled' || (match.bestOf !== null && match.bestOf !== 3)) { outside.push(seriesId); continue; }
    if (match.status !== 'played' || match.bestOf === null) { unresolved.push(seriesId); continue; }
    const result = byId.get(seriesId);
    const attempts = journal.filter(r => r.seriesId === seriesId).sort((a,b) => numericOrder(a.id,b.id));
    const reviewed = attempts.map(row => ({row, reason: attemptReason(row, match, result)}));
    const selected = reviewed.filter(a => a.reason === null).map(a => a.row)
      .sort((a,b) => numericOrder(a.committedUs,b.committedUs) || numericOrder(a.id,b.id))[0];
    const audit = {seriesId, journalId: selected?.id ?? null, reason: null,
      attempts: reviewed.map(({row,reason}) => ({id: row.id, reason: reason ?? (row === selected ? 'PRIMARY' : 'REVISION')}))};
    played.push(audit);
    if (!selected) { audit.reason = attempts.length ? 'NO_ELIGIBLE_ISSUE' : 'NO_ATTEMPT'; continue; }
    if (!result.verifiedWinnerId) { audit.reason = 'WINNER_UNVERIFIED'; continue; }
    assert([match.teamA, match.teamB].includes(result.verifiedWinnerId), 'winner outside canonical pair');
    const row = {seriesId, editionId, actualStartUs: result.actualStartUs, teamAWon: result.verifiedWinnerId === match.teamA,
      direct: selected.direct, iid: seriesCandidateProbability(selected.direct, 3), constant: 0.5};
    allIssued.push(row);
    if (!result.firstFives) audit.reason = 'FIRST_FIVES_UNKNOWN';
    else if (!sameFives(selected.fives, result.firstFives)) audit.reason = 'FIRST_FIVES_CHANGED';
    else { primary.push(row); audit.laterChange = result.laterChange; }
  }
  const chronological = (a,b) => numericOrder(a.actualStartUs,b.actualStartUs) || numericOrder(a.seriesId,b.seriesId);
  primary.sort(chronological); allIssued.sort(chronological);
  const complete = inventoryComplete && !unlisted.length && !unresolved.length;
  const denominator = complete ? played.length : null;
  const coverage = denominator ? primary.length / denominator : null;
  return { syntheticOnly: true, registered: false, deployable: false, denominator, coverage, outside, unresolved, unlisted, played,
    primaryCount: primary.length, allIssuedWithWinner: allIssued.length,
    assessment: complete ? terminal(primary, coverage) : null,
    allIssuedMetrics: complete ? scores(allIssued,'constant').after : null };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(assessSyntheticJournal(syntheticJournal()), null, 2));
}
