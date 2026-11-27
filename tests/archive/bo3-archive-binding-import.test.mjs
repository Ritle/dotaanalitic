import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,rm,rmdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {sql} from '../../packages/db/dist/index.js';
import {AuthService} from '../../apps/api/dist/modules/auth/service.js';
import {readSeriesResults} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {testDatabase} from '../helpers/postgres.ts';
import {defaultArchive,loadBindingArchive} from '../../tools/research/load-bo3-binding-archive.mjs';
import {previewBo3Binding} from '../../tools/research/bo3-binding-preview.mjs';
import {importBo3Binding} from '../../tools/research/import-bo3-binding.mjs';

// Opt-in rehearsal with the pinned local archive and an isolated PostgreSQL server.
test('archive import rechecks evidence, rolls back failures, deduplicates concurrent writes and passes journal verification',async()=>{
  const fixture='1793327';
  const preview=previewBo3Binding(fixture,loadBindingArchive(defaultArchive));
  assert.equal(preview.status,'ready_for_review');
  const database=await testDatabase(),{db}=database;
  const counts=async()=>(await sql`SELECT (SELECT count(*) FROM leagues) leagues,(SELECT count(*) FROM teams) teams,
    (SELECT count(*) FROM tournament_history_organizations) organizations,(SELECT count(*) FROM series) series,
    (SELECT count(*) FROM bo3_pair_reviews) reviews,(SELECT count(*) FROM journal_provider_result_receipts) results,
    (SELECT count(*) FROM provider_reference_snapshots) reference_snapshots,(SELECT count(*) FROM provider_ingest_receipts) receipts,
    (SELECT count(*) FROM match_field_observations) observations,(SELECT count(*) FROM training_dataset_maps) training,
    (SELECT coalesce(jsonb_object_agg(id::text,data_revision::text),'{}'::jsonb) FROM matches) revisions`.execute(db)).rows[0];
  try {
    const {id:owner}=await new AuthService(db).provision('archive-import-owner',randomBytes(32).toString('hex'));
    const before=await counts();
    const partial=await importBo3Binding(db,'1793320');
    assert.equal(partial.status,'refused');
    assert(partial.reasons.includes('MAP_METADATA_MISSING'));
    assert.equal(partial.maps[1].openDotaMatchId,null);
    const changed=await importBo3Binding(db,fixture,'0'.repeat(64));
    assert.deepEqual(changed.reasons,['BINDING_EVIDENCE_CHANGED']);
    const scratch=await mkdtemp(join(tmpdir(),'bo3-archive-evidence-'));
    try {
      const manifest=JSON.parse(await readFile(defaultArchive,'utf8'));
      const detailPath=join(scratch,'changed-detail.json');
      await writeFile(detailPath,(await readFile(manifest.details[0].path,'utf8'))+' ');
      manifest.details[0].path=detailPath;
      const path=join(scratch,'manifest.json');
      await writeFile(path,JSON.stringify(manifest));
      await assert.rejects(importBo3Binding(db,fixture,preview.bindingSha256,path),/Контрольная сумма/);
    } finally {
      await rm(join(scratch,'changed-detail.json'),{force:true});
      await rm(join(scratch,'manifest.json'),{force:true});
      await rmdir(scratch);
    }
    assert.deepEqual(await counts(),before);

    // Fail after both maps have been imported, immediately before persisting the review.
    await sql`CREATE FUNCTION reject_archive_review() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'archive-test-interruption'; END $$`.execute(db);
    await sql`CREATE TRIGGER reject_archive_review BEFORE INSERT ON bo3_pair_reviews
      FOR EACH ROW EXECUTE FUNCTION reject_archive_review()`.execute(db);
    await assert.rejects(importBo3Binding(db,fixture,preview.bindingSha256),/archive-test-interruption/);
    assert.deepEqual(await counts(),before);
    await sql`DROP TRIGGER reject_archive_review ON bo3_pair_reviews`.execute(db);
    const run=()=>importBo3Binding(db,fixture,preview.bindingSha256);
    const pair=await Promise.all([run(),run()]);
    assert.deepEqual(pair.map(r=>r.status).sort(),['already_imported','imported']);
    assert.equal(pair[0].reviewId,pair[1].reviewId);
    assert.deepEqual(pair[0].maps,pair[1].maps);
    const after=await counts();
    assert.equal(after.reviews,'1');
    assert.equal(after.series,'1');
    assert.equal(after.results,'1');
    assert.equal(after.training,'0');
    assert.deepEqual(Object.keys(after.revisions).sort(),preview.maps.map(m=>m.openDotaMatchId).sort());
    assert.equal((await run()).status,'already_imported');
    assert.deepEqual(await counts(),after);

    const meeting={providerMatchId:fixture,...preview.scope,teamA:preview.teams[0],teamB:preview.teams[1]};
    const result=(await readSeriesResults(db,owner,[meeting])).get(fixture);
    assert.equal(result.state,'verified');
    assert.equal(result.seriesId,preview.candidateSeriesId);
    assert.equal(result.pairReviewId,pair[0].reviewId);
    assert.deepEqual([result.scoreA,result.scoreB],preview.score);
    assert.deepEqual(result.maps,pair[0].maps.map(({position,...map})=>map));
  } finally { await database.close(); }
});
