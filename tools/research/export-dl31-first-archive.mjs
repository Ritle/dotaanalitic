import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {FirstLeagueRequest} from './dl30-first-collection.mjs';
import {FirstArchive} from './verify-dl31-first-archive.mjs';
import {archiveBody,archiveSha as sha} from './conditional-blob-archive.mjs';

export async function exportDl31FirstArchive(db,raw,root) {
  const {registrationSha256,operationId} = FirstLeagueRequest.parse(raw);
  const {rows:[row]} = await sql`SELECT p.evidence::jsonb->>'openDotaLeagueId' AS league_id,
      (p.evidence::jsonb->>'firstScheduledAt')::timestamptz AS first_start,
      r.observed_at AS registered_at,q.endpoint,q.reserved_at,
      a.observed_at,a.http_status,a.result_code,a.body_sha256,a.body
    FROM dl31_first_requests q JOIN dl31_first_responses a USING (operation_id)
    JOIN dl31_registration_receipts r ON r.digest=q.registration_sha256 AND r.singleton
    JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    WHERE q.registration_sha256=${registrationSha256} AND q.operation_id=${operationId}::uuid`.execute(db);
  assert(row?.body,'dl31_archived_response_required');
  const body = archiveBody(row.body);
  assert.equal(body.sha256,row.body_sha256,'dl31_archive_database_sha_mismatch');
  const manifest = FirstArchive.parse({format:'dl31-first-archive-v1',registrationSha256,operationId,
    leagueId:row.league_id,endpoint:row.endpoint,registeredAt:row.registered_at.toISOString(),
    firstScheduledAt:row.first_start.toISOString(),reservedAt:row.reserved_at.toISOString(),observedAt:row.observed_at.toISOString(),
    httpStatus:row.http_status,validationCode:row.result_code,bodyBytes:body.byteLength,bodySha256:body.sha256});
  await mkdir(root,{recursive:true});
  const directory = await mkdtemp(join(root,'dl31-first-archive-'));
  const bytes = Buffer.from(JSON.stringify(manifest,null,2)+'\n');
  await writeFile(join(directory,'response.json'),row.body,{flag:'wx',flush:true,mode:0o600});
  await writeFile(join(directory,'archive.json'),bytes,{flag:'wx',flush:true,mode:0o600});
  return {directory,archiveSha256:sha(bytes),bodySha256:body.sha256,bodyBytes:body.byteLength};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let db;
  try {
    const [registrationSha256,operationId,...extra] = process.argv.slice(2);
    assert(process.env.DATABASE_URL && registrationSha256 && operationId && !extra.length,
      'usage: export-dl31-first-archive.mjs RECEIPT_SHA OPERATION_UUID');
    db = createDatabase(process.env.DATABASE_URL);
    console.log(JSON.stringify(await exportDl31FirstArchive(db,{registrationSha256,operationId},resolve('.tools')),null,2));
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'archive_export_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'archive_export_failed'}));
    process.exitCode = 1;
  } finally { await db?.destroy(); }
}
