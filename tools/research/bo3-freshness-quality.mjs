import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { compare } from './bo3-gap-comparison.mjs';
import { sha } from './bo3-gap-source.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { orientations } from './bo3-queue-calibration.mjs';
import { orderByProvider } from './bo3-queue-orientation.mjs';
import { verifiedWinner } from './bo3-queue-quality.mjs';
import { allowedMaps, earlierMaps } from './bo3-uniform-history.mjs';

const prefix = 'docs/evidence/s3-09-';
const inputs = {
  prior: '98d000236d80d2ad5cced1529da03a2431a8c66ec6b930f54f8280b376e33357',
  actual: 'e2526c8cfc3ebbbbbdb6d528b1c112179c68175bcefeb0ac8bd0a2face1c963a',
  orientation: 'db8b05dd7faa365b8897c0a447826813b83d24fb0e62741f339b014b0a41e00d',
};
function bySeries(rows) {
  const index = new Map(rows.map(r => [r.seriesId, r]));
  assert.equal(index.size, rows.length);
  return index;
}
function pick(p, r) {
  return p === 0.5 ? null : p > 0.5 ? r.teamAId : r.teamBId;
}
export function changedPick(r) {
  const from = pick(r.before, r), to = pick(r.after, r);
  if (from === to) return null;
  const winner = r.teamAWon ? r.teamAId : r.teamBId;
  const effect = from === null ? 'tie_resolved' : to === null ? 'became_tie' : to === winner ? 'corrected' : 'new_error';
  return { edition:r.edition, seriesId:r.seriesId, from, to, winner, effect };
}
async function evaluate() {
  const prior = await pinned(prefix+'bo3-queue-quality.json',inputs.prior);
  const actual = await pinned(prefix+'bo3-freshness-actual.json',inputs.actual);
  const orientation = await pinned(prefix+'bo3-queue-orientation.json',inputs.orientation);
  assert.equal(orientation.qualityHash,inputs.prior);
  const imported = await pinned(prefix+'bo3-freshness-import.json',actual.receiptSha256);
  assert.equal(imported.priorReceiptSha256,prior.receiptSha256);
  assert.deepEqual(imported.inventory,actual.inventory);
  const { history, inventory } = prepareReleaseHistory(await pinned(actual.inventory.path,actual.inventory.sha256));
  assert(!history.syntheticOnly);
  const predecessor = await pinned(prefix+'bo3-gap-comparison.json',prior.previousSha256);
  const registered = [], labels = [], held = { editions:new Set(), series:new Set(), maps:new Set() };
  for (const [scope, hashes] of Object.entries(predecessor.sources)) {
    const reg = await pinned(prefix+scope+'-bo3-registration.json',hashes.registration);
    const terminal = await pinned(prefix+scope+'-bo3-terminal-assessment.json',hashes.terminal);
    assert.equal(reg.window.bestOf,3); assert.equal(terminal.registrationSha256,hashes.registration);
    reg.window.editionIds.forEach(id => held.editions.add(id));
    for (const r of reg.rows) {
      held.series.add('opendota:'+r.seriesId); r.mapIds.forEach(id => held.maps.add(id)); registered.push(r);
    }
    labels.push(...terminal.labels);
  }
  const targets = bySeries(registered), outcomes = bySeries(labels), old = bySeries(prior.rows), ordered = bySeries(orientation.rows);
  assert.deepEqual([...bySeries(actual.rows).keys()].sort(),[...old.keys()].sort());
  assert.equal(targets.size,prior.denominator); assert.equal(old.size+prior.excluded.length,targets.size);
  const maps = allowedMaps(history.maps,inventory.metadata,held), ids = identityLookup(history.identities,inventory.source.request.snapshotAt);
  const members = team => team.map(({accountId}) => {
    assert(ids.has(accountId)); return {accountId,playerId:ids.get(accountId)};
  });
  const rows = [];
  for (const fresh of actual.rows) {
    const r = targets.get(fresh.seriesId), s = r.scenario, baseline = old.get(r.seriesId);
    assert(r.included && s.lineup.basis==='actual_lineup_reconstructed');
    assert.equal(fresh.featureStatus,'ready'); assert.equal(fresh.beforeFeatureSha256,baseline.afterFeatureSha256);
    assert.equal(fresh.cutoffAtUs,s.cutoffAtUs); assert.equal(baseline.cutoffAtUs,s.cutoffAtUs);
    for (const k of ['teamAId','teamBId','edition']) assert.equal(r[k],baseline[k]);
    const body = {...history,maps:earlierMaps(maps,s.cutoffAtUs)};
    delete body.sourceFingerprint;
    const feature = createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(
      {...s,teamA:members(s.teamA),teamB:members(s.teamB)});
    assert.equal(feature.status,'ready'); assert.equal(feature.fingerprint,fresh.featureSha256);
    const after = eloLink(feature.features.eloDifference);
    const teamAWon = verifiedWinner(r,outcomes.get(r.seriesId));
    assert.equal(teamAWon,baseline.teamAWon);
    const row = { seriesId:r.seriesId, edition:r.edition, cutoffAtUs:s.cutoffAtUs, teamAId:r.teamAId, teamBId:r.teamBId, teamAWon,
      beforeFeatureSha256:baseline.afterFeatureSha256, afterFeatureSha256:feature.fingerprint,
      playersWithFresherHistory:fresh.players.filter(p=>p.afterAgeDays<p.beforeAgeDays).length,
      eloDifference:feature.features.eloDifference, before:baseline.after, after };
    const normalized = orderByProvider(row), frozen = ordered.get(row.seriesId);
    for (const k of ['edition','teamAId','teamBId','teamAWon']) assert.equal(normalized[k],frozen[k]);
    assert.equal(normalized.before,frozen.after);
    rows.push(row);
  }
  const registeredOrder = compare(rows), normalized = rows.map(orderByProvider);
  const providerOrder = compare(normalized);
  for (const key of ['before','after']) for (const k of ['correct','ties','brier','logLoss']) {
    assert(Math.abs(registeredOrder[key][k]-providerOrder[key][k])<1e-12);
  }
  for (const k of ['n','correct','accuracy','brier','logLoss','ece']) assert(Math.abs(registeredOrder.before[k]-prior.paired.after[k])<1e-12);
  const changes = rows.map(changedPick).filter(Boolean);
  return { format:'bo3-freshness-paired-quality-v1', inputs, codeSha256:sha(await readFile(new URL(import.meta.url))),
    inventory:actual.inventory, denominator:prior.denominator, exclusions:prior.excluded.length, evaluated:rows.length,
    developmentOnly:true, prospective:false, activated:false, registeredOrder, providerOrder,
    favorite:{before:orientations(normalized,'before').favorite,after:orientations(normalized,'after').favorite},
    editions:Object.fromEntries([...held.editions].sort().map(e=>[e,compare(rows.filter(r=>r.edition===e))])),
    improvedHistory:compare(rows.filter(r=>r.playersWithFresherHistory>0)), sameLatestMaps:compare(rows.filter(r=>r.playersWithFresherHistory===0)),
    changes, rows };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2]; assert(['build','verify'].includes(mode));
  const report=await evaluate(), bytes=JSON.stringify(report,null,2)+'\n', file=prefix+'bo3-freshness-quality.json';
  if(mode==='build') await saveOnce(file,bytes); else assert.equal(await readFile(file,'utf8'),bytes);
  console.log(mode,report.evaluated,report.registeredOrder.before.correct,report.registeredOrder.after.correct,sha(bytes));
}
