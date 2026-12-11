import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {compileDl31SourceRuntime} from '../../tools/research/build-dl31-source-archive.mjs';
import {exportInSnapshot} from '../../tools/research/export-dl30-h2-archive.mjs';
import {prepareEnrollment} from '../../tools/research/prepare-dl30-h2-enrollment.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildSharedH2Membership,planSharedReservation} from '../../tools/research/dl30-h2-shared-membership.mjs';

test('CLI rejects a changed membership or an early cutoff before reading the history or database',async()=>{
  const dir = await mkdtemp(join(tmpdir(),'dl30-export-gate-'));
  const path = join(dir,'membership.json');
  const bytes = JSON.stringify({reservationSha256:'bfb0d70269f2e63f23b7bad3db775502ef49cff718bafbb4bb5802ea58c766cc'});
  const script = fileURLToPath(new URL('../../tools/research/export-dl30-h2-archive.mjs',import.meta.url));
  const run = digest=>promisify(execFile)(process.execPath,[script,path,digest,join(dir,'missing-history'),
    'a'.repeat(64),'2026-12-13T23:59:59.999Z',join(dir,'out')],{env:{...process.env,DATABASE_URL:''}});
  try {
    await writeFile(path,bytes);
    await assert.rejects(run('0'.repeat(64)),error=>error.code===1 && error.stderr.trim()==='discovery_file_sha_mismatch');
    await assert.rejects(run(sha(bytes)),error=>error.code===1 && error.stderr.trim()==='outside_closed_review');
  } finally { await unlink(path); await rmdir(dir); }
});

test('exports exact PostgreSQL receipt pairs for a complete synthetic BO3 into H2 enrollment',
  {skip:!process.env.H2_TEST_DATABASE_URL},async()=>{
    compileDl31SourceRuntime();
    const {enrollmentFixture} = await import('../fixtures/conditional-enrollment.mjs');
    const {archive,input} = enrollmentFixture();
    const empty = {mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
    const registeredAt = '2026-12-11T03:01:00.000Z';
    const data = planSharedReservation(Date.parse(registeredAt),empty,empty,{});
    const targets = archive.targetMapIds.map(id=>archive.receipts.find(row=>row.matchId===id));
    const membership = buildSharedH2Membership({data,storedAt:registeredAt,sha256:sha(JSON.stringify(data))},[
      {slot:data.slots[0],h2Membership:{seriesId:'99',firstMapAt:input.window.fromAt,
        maps:targets.map(({matchId,receiptId})=>({matchId,receiptId}))}}
    ],empty);
    const history = {...archive,targetMapIds:[],receipts:archive.receipts.filter(r=>!archive.targetMapIds.includes(r.matchId))};
    const db = createDatabase(process.env.H2_TEST_DATABASE_URL);
    try {
      await db.transaction().execute(async tx=>{
        await sql`CREATE TEMP TABLE series (id bigint,provider text,provider_series_id text) ON COMMIT DROP`.execute(tx);
        await sql`CREATE TEMP TABLE leagues (id bigint,opendota_league_id bigint) ON COMMIT DROP`.execute(tx);
        await sql`CREATE TEMP TABLE matches (id bigint,series_id bigint,map_number int,league_id bigint,
          is_pro boolean,radiant_win boolean,started_at timestamptz,duration_seconds int) ON COMMIT DROP`.execute(tx);
        await sql`CREATE TEMP TABLE provider_ingest_receipts (id bigint,provider text,status text,provider_match_id text,
          canonical_match_id bigint,payload_sha256 text,adapter_version text,fetched_at timestamptz,source_payload jsonb) ON COMMIT DROP`.execute(tx);
        await sql`INSERT INTO pg_temp.series VALUES (55,'opendota','99')`.execute(tx);
        await sql`INSERT INTO pg_temp.leagues VALUES (77,300)`.execute(tx);
        for (const [i,r] of targets.entries()) {
          const m=JSON.parse(r.rawBody);
          await sql`INSERT INTO pg_temp.matches VALUES (${r.matchId},55,${i+1},77,true,${m.radiant_win},
            to_timestamp(${m.start_time}),${m.duration})`.execute(tx);
          await sql`INSERT INTO pg_temp.provider_ingest_receipts VALUES (${r.receiptId},'opendota','accepted',
            ${r.matchId},${r.matchId},${r.originalPayloadSha256},${r.adapterVersion},${r.fetchedAt},${r.rawBody}::jsonb)`.execute(tx);
        }
        const run = ()=>exportInSnapshot(tx,membership,history,archive.recordedAt,'b'.repeat(64));
        const result = await run();
        assert.deepEqual(result,await run());
        assert.deepEqual(result.targetMapIds,archive.targetMapIds);
        const exported = result.receipts.slice(-2);
        assert.deepEqual(exported.map(r=>[r.receiptId,r.originalPayloadSha256]),
          targets.map(r=>[r.receiptId,r.originalPayloadSha256]));
        assert(exported.every(r=>r.kind==='stored_projection' && sha(r.rawBody)===r.bodySha256));
        assert.deepEqual((await prepareEnrollment(membership,result,input)).preparedTargetIds,archive.targetMapIds);
        await sql`INSERT INTO pg_temp.matches VALUES (123,55,3,77,true,false,now(),3600)`.execute(tx);
        await assert.rejects(run,/series_members_changed/);
        await sql`DELETE FROM pg_temp.matches WHERE id=123`.execute(tx);
        await sql`UPDATE pg_temp.provider_ingest_receipts SET canonical_match_id=123 WHERE id=${targets[1].receiptId}`.execute(tx);
        await assert.rejects(run,/receipt_or_verified_map_missing/);
      });
    } finally { await db.destroy(); }
  });
