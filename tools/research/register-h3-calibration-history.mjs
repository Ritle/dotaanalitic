/** Append only the three previously used EWC maps and their complete series keys. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha} from './exposure-ledger-core.mjs';
import {exposureSnapshot, fromKeys, sharedExposure} from './shared-exposure.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

const audit = new URL('../../docs/evidence/s3-04-h3-calibration-provenance.json', import.meta.url);
const auditHash = '2feef9e9aa3d35da1a8e4c36f802070c42a56b5ad690de2ae2e2dfb3c5d1815e';
const reviewed = {'1118055':['8885275216'], '1118078':['8885470551'], '1118150':['8885723512']};

export function historyInventory(report) {
  assert.equal(report.format, 'h3-calibration-provenance-v1');
  assert.deepEqual(report.exposureBefore.missingBySeries, reviewed, 'unexpected_scope');
  for (const [sid, [mid]] of Object.entries(reviewed)) {
    const source = report.maps[mid];
    assert.equal(source.seriesId, sid);
    assert.equal(source.leagueId, '19785');
    assert.equal(source.target, false);
    assert(!report.series[sid] && source.usedBy.length && source.historyPackets.includes('ewcTransfer'));
    const references = Object.keys(report.series).filter(s => report.series[s].historyIds.includes(mid));
    assert.deepEqual(references.sort(), source.usedBy, 'wrong_dependencies');
  }
  return fromKeys(Object.values(reviewed).flat(), Object.keys(reviewed).map(s => JSON.stringify(['opendota',s])));
}

export function checkExclusions(inventory) {
  const excluded = Object.fromEntries(Object.entries(inventory).map(([k,v]) => [k,new Set(v)]));
  for (const [sid, ids] of Object.entries(reviewed)) {
    for (const [seriesId, mapIds] of [[sid,[]],[null,ids]]) {
      const row = screenExposure({seriesId, mapIds, meetingId:null}, excluded);
      assert.equal(row.status, 'excluded_whole_series', 'incomplete_exclusion:' + sid);
    }
  }
}

export async function buildSnapshot() {
  const bytes = await readFile(audit);
  assert.equal(sha(bytes), auditHash, 'changed_provenance');
  const report = JSON.parse(bytes);
  const inputs = {adapter:sha(await readFile(new URL(import.meta.url))), provenance:auditHash,
    transfer:report.inputs.packets.ewcTransfer, calendar:report.inputs.openDotaCalendar};
  const text = await exposureSnapshot('series-review', inputs, historyInventory(report));
  return {text, revision:sha(text), before:report.exposureBefore.revisionsSha256};
}

export async function run(mode, registry = sharedExposure) {
  assert(['--offline','--verify','--publish'].includes(mode), 'use --offline | --verify | --publish');
  const {text, revision, before} = await buildSnapshot();
  const {inventory} = JSON.parse(text);
  checkExclusions(inventory);
  const summary = {mode, revision, inventory};
  if (mode === '--offline') return summary;
  const url = process.env.RESEARCH_DATABASE_URL;
  let state = await registry(url);
  const alreadyRecorded = state.revisions.includes(revision);
  if (!alreadyRecorded && mode === '--publish') {
    assert.equal(sha(state.revisions.join('')), before, 'review_updated_registry_first');
    state = await registry(url, text);
  }
  assert(state.revisions.includes(revision), 'revision_not_found');
  checkExclusions(state.inventory);
  return {...summary, alreadyRecorded, revisions:state.revisions.length, observedAt:state.observedAt,
    revisionsSha256:sha(state.revisions.join('')),
    totals:Object.fromEntries(Object.entries(state.inventory).map(([k,v]) => [k,v.length]))};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert(process.argv.length <= 3, 'unexpected_arguments');
  console.log(JSON.stringify(await run(process.argv[2] ?? '--offline')));
}
