import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {EvaluationDiscoveryRowsSchema} from '../../packages/contracts/dist/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {archiveBody,archiveLimits} from './conditional-blob-archive.mjs';
import {parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {id} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Time = z.iso.datetime({precision:3});
const ValidationCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).nullable();
export const FirstArchive = z.object({
  format:z.literal('dl31-first-archive-v1'),registrationSha256:Hash,operationId:z.uuid(),
  leagueId:z.string().regex(/^[1-9][0-9]{0,18}$/),endpoint:z.string(),
  registeredAt:Time,firstScheduledAt:Time,reservedAt:Time,observedAt:Time,
  httpStatus:z.number().int().min(200).max(299),validationCode:ValidationCode,
  bodySha256:Hash,bodyBytes:z.number().int().min(0).max(archiveLimits.bodyBytes)
}).strict();
const decode = bytes => parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));

export function verifyDl31FirstArchive(manifest,bytes) {
  const archive = FirstArchive.parse(manifest);
  const leagueId = id(archive.leagueId);
  assert.equal(archive.endpoint,'/leagues/'+leagueId+'/matches','dl31_archive_endpoint_mismatch');
  const {fromInclusive,untilExclusive} = proposal.window;
  assert(archive.registeredAt < archive.firstScheduledAt && archive.firstScheduledAt >= fromInclusive &&
    archive.firstScheduledAt <= archive.reservedAt && archive.reservedAt < untilExclusive &&
    archive.reservedAt <= archive.observedAt,'dl31_archive_clock_mismatch');
  const body = archiveBody(bytes);
  assert.equal(body.sha256,archive.bodySha256,'dl31_archive_body_sha_mismatch');
  assert.equal(body.byteLength,archive.bodyBytes,'dl31_archive_body_length_mismatch');
  assert.equal(archive.validationCode,null,'dl31_archive_response_invalid');
  const rows = EvaluationDiscoveryRowsSchema.parse(decode(bytes));
  assert.equal(new Set(rows.map(row=>row.match_id)).size,rows.length,'dl31_archive_duplicate_match_id');
  const maps = rows.map(row=>{
    const startedAt = row.start_time === null ? null : new Date(row.start_time*1000).toISOString();
    const reasons = [];
    if (row.leagueid !== null && row.leagueid !== leagueId) reasons.push('LEAGUE_ENDPOINT_CONFLICT');
    if (startedAt === null) reasons.push('START_UNKNOWN');
    else {
      if (startedAt < archive.firstScheduledAt || startedAt >= untilExclusive) reasons.push('START_OUTSIDE_REGISTERED_WINDOW');
      if (startedAt > archive.observedAt) reasons.push('START_AFTER_OBSERVATION');
    }
    return {matchId:row.match_id,seriesId:row.series_id,startedAt,
      status:reasons.length ? 'requires_scope_review' : 'candidate',reasons};
  }).sort((a,b)=>BigInt(a.matchId)<BigInt(b.matchId)?-1:1);
  return {format:'dl31-first-map-candidates-v1',registrationSha256:archive.registrationSha256,
    operationId:archive.operationId,leagueId,observedAt:archive.observedAt,bodySha256:archive.bodySha256,
    candidateCount:maps.filter(row=>row.status==='candidate').length,maps,
    completeSeriesVerified:false,evaluationAllowed:false};
}

export async function readDl31FirstArchive(directory,expectedSha) {
  Hash.parse(expectedSha);
  const {bytes:manifest} = await bounded(join(directory,'archive.json'),16384,expectedSha);
  const archive = FirstArchive.parse(decode(manifest));
  assert.equal(archive.validationCode,null,'dl31_archive_response_invalid');
  const {bytes:body} = await bounded(join(directory,'response.json'),archiveLimits.bodyBytes,archive.bodySha256);
  return {...verifyDl31FirstArchive(archive,body),archiveSha256:expectedSha};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [directory,expectedSha,...extra] = process.argv.slice(2);
    assert(directory && expectedSha && !extra.length,'usage: verify-dl31-first-archive.mjs ARCHIVE_DIR ARCHIVE_SHA');
    console.log(JSON.stringify(await readDl31FirstArchive(directory,expectedSha),null,2));
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'archive_rejected',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_archive'}));
    process.exitCode = 1;
  }
}
