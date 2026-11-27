import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,rm,rmdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {MatchContextRepository,sql} from '../../packages/db/dist/index.js';
import {AuthService} from '../../apps/api/dist/modules/auth/service.js';
import {readSeriesResults} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {testDatabase} from '../helpers/postgres.ts';
import {defaultArchive,loadBindingArchive} from '../../tools/research/load-bo3-binding-archive.mjs';
import {previewBo3Binding,sha} from '../../tools/research/bo3-binding-preview.mjs';
import {importBo3Binding} from '../../tools/research/import-bo3-binding.mjs';
import {collectBo3Details} from '../../tools/research/collect-bo3-binding-details.mjs';
import {OpenDotaError} from '../../packages/ingestion/dist/index.js';

test('pinned result replaces a stale observation only for its own fixture and with intact bytes',async()=>{
  const base=loadBindingArchive(defaultArchive);
  const fixture='1793327';
  const prior=base.receipts.find(r=>r.provider_match_id===fixture);
  const observation=JSON.parse(prior.observation_text);
  observation.source.fetchedAt='2026-11-27T20:50:18.380Z';
  const directory=await mkdtemp(join(tmpdir(),'dota-bo3-result-'));
  const path=join(directory,'result.json'),manifestPath=join(directory,'manifest.json');
  const bytes=JSON.stringify({observation,recordedAt:'2026-11-27T20:50:19.000Z'});
  const pin={path,fixture,sha256:sha(bytes)};
  try {
    await writeFile(path,bytes);
    await writeFile(manifestPath,JSON.stringify({...base.manifest,results:[pin]}));
    const archive=loadBindingArchive(manifestPath);
    assert.deepEqual(archive.receipts.slice(0,-1),base.receipts);
    assert.equal(archive.receipts.at(-1).terminal,'f');
    assert.equal(previewBo3Binding(fixture,archive).status,'ready_for_review');
    await writeFile(manifestPath,JSON.stringify({...base.manifest,results:[{...pin,fixture:'1793341'}]}));
    assert.throws(()=>loadBindingArchive(manifestPath),/RESULT_ARCHIVE_CONFLICT/);
    await writeFile(manifestPath,JSON.stringify({...base.manifest,results:[pin]}));
    await writeFile(path,bytes+' ');
    assert.throws(()=>loadBindingArchive(manifestPath),/result\.json/);
  } finally {
    await rm(path,{force:true});
    await rm(manifestPath,{force:true});
    await rmdir(directory);
  }
});

test('Valve pins the missing Aurora series field and the journal verifies all three outcomes',{
  skip:!process.env.BO3_VALVE_ARCHIVE
},async()=>{
  const path=process.env.BO3_VALVE_ARCHIVE,fixture='1793320';
  const archive=loadBindingArchive(path);
  const preview=previewBo3Binding(fixture,archive);
  assert.equal(preview.status,'ready_for_review');
  const middle='9086957012';
  assert.equal(JSON.parse(archive.details.find(d=>d.source.endpoint==='/matches/'+middle).body).series_id,null);
  const database=await testDatabase(),{db}=database;
  try {
    const {id:owner}=await new AuthService(db).provision('valve-import-owner',randomBytes(32).toString('hex'));
    const run=()=>importBo3Binding(db,fixture,preview.bindingSha256,path);
    const first=await run();
    assert.equal(first.status,'imported');
    const second=await run();
    assert.equal(second.status,'already_imported');
    assert.deepEqual(second.maps,first.maps);
    const {rows}=await sql`SELECT evidence_ref,availability_class,earliest_stage,known_at FROM match_field_observations
      WHERE match_id=${middle} AND field_name='context.series_id' AND provider='valve'`.execute(db);
    assert.deepEqual(rows,[{evidence_ref:'sha256:'+archive.valve.source.sha256,availability_class:'retrospective_fact',
      earliest_stage:'post_match',known_at:null}]);
    const meeting={providerMatchId:fixture,...preview.scope,teamA:preview.teams[0],teamB:preview.teams[1]};
    const result=(await readSeriesResults(db,owner,[meeting])).get(fixture);
    assert.equal(result.state,'verified',JSON.stringify(result));
    assert.deepEqual([result.seriesId,result.scoreA,result.scoreB],['1167468',2,1]);
    assert.deepEqual(result.maps,first.maps.map(({position,...m})=>m));
    await new MatchContextRepository(db).append({matchId:middle,fact:{field:'series_id',value:null},eventAt:null,
      knownAt:null,fetchedAt:new Date().toISOString(),availability:'retrospective_fact',earliestStage:'post_match',
      provider:'valve',providerRecordId:'1167468',evidenceRef:'test:disputed-binding',adapterVersion:'valve-league-bracket-v1',
      reviewState:'conflict'});
    const disputed=(await readSeriesResults(db,owner,[meeting])).get(fixture);
    assert.deepEqual([disputed.state,disputed.reason,disputed.mapNumber],['provider','CANONICAL_MAPS_UNVERIFIED',2]);
    await assert.rejects(run(),/MAP_SERIES_CONFLICT/);
  } finally {await database.close();}
});

test('detail collection resumes after 429 and replays verified receipts without HTTP',async()=>{
  const fixture='1793327';
  const base=loadBindingArchive(defaultArchive);
  const directory=await mkdtemp(join(tmpdir(),'dota-bo3-details-'));
  try {
    const manifest=join(directory,'base.json');
    await writeFile(manifest,JSON.stringify({...base.manifest,details:[]}),{flag:'wx'});
    const ids=previewBo3Binding(fixture,base).maps.map(m=>m.openDotaMatchId);
    const requests=[];
    let block=true;
    const client=limit=>({
      get requestsUsed(){return requests.length;},
      async getMatchSource(id){
        assert(requests.length<limit);
        requests.push(id);
        if(block && id===ids[1])throw new OpenDotaError('source_rate_limited',null,429,30000);
        const {body,source}=base.details.find(d=>d.source.endpoint==='/matches/'+id);
        return {rawBody:body,source};
      }
    });
    const first=await collectBo3Details(fixture,manifest,directory,client);
    assert.deepEqual(requests,ids);
    assert.equal(first.error.httpStatus,429);
    assert.deepEqual(first.downloaded,[ids[0]]);
    assert.equal(first.preview.status,'incomplete');
    requests.length=0;
    block=false;
    const resumed=await collectBo3Details(fixture,manifest,directory,client);
    assert.deepEqual(requests,[ids[1]]);
    assert.deepEqual(resumed.reused,[ids[0]]);
    assert.equal(resumed.preview.status,'ready_for_review');
    const noHttp=()=>{throw new Error('unexpected OpenDota request');};
    const repeat=await collectBo3Details(fixture,manifest,directory,noHttp);
    assert.equal(repeat.attempts,0);
    assert.equal(repeat.archivePath,resumed.archivePath);
    assert.equal(repeat.preview.bindingSha256,resumed.preview.bindingSha256);
    assert.equal((await collectBo3Details('1793320',manifest,directory,noHttp)).attempts,0);
    const cache=join(directory,'match-'+ids[0]+'.json');
    const receipts=JSON.parse(await readFile(cache,'utf8'));
    receipts[0].body+=' ';
    await writeFile(cache,JSON.stringify(receipts));
    await assert.rejects(collectBo3Details(fixture,manifest,directory,noHttp),/source_hash_mismatch/);
    assert.throws(()=>loadBindingArchive(resumed.archivePath),/сумма/);
  } finally {
    // Only delete the test's own, uniquely named files.
    const {readdir}=await import('node:fs/promises');
    for (const name of await readdir(directory)) await rm(join(directory,name));
    await rmdir(directory);
  }
});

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
