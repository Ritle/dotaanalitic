import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {archiveQuery,candidates,pinned,sha} from './bo5-finalist-archive-probe.mjs';
import {exposureSnapshot,fromKeys,sharedExposure} from './shared-exposure.mjs';

const historyHash='9ace80d2870bfcae7a5a689834d63708ae57b8aa3757cb17aa5183cc1e6ad670';
const accountsHash='fb9eb6692a6fb1fb4a5ef4933f0729be415cc5d1b899a12f9bc851ecc9c9fc26';
const read=path=>JSON.parse(readFileSync(path));

async function localFacts(client,t) {
  const result=await client.query(`
    SELECT (SELECT count(*)::int FROM match_field_observations
      WHERE match_id=$1 AND field_name='context.lineup' AND availability_class='verified_asof'
        AND known_at<$2 AND known_at<=fetched_at AND (event_at IS NULL OR event_at<$2)
        AND earliest_stage='pre_match' AND review_state IN ('accepted','conflict')
        AND btrim(evidence_ref)<>'') AS lineup_facts,
      (SELECT count(*)::int FROM upcoming_forecast_preparations
       WHERE provider_match_id=$3 AND created_at<$2) AS preparations,
      (SELECT count(*)::int FROM upcoming_source_observations
       WHERE source_fetched_at<$2 AND cache_key LIKE 'tournament:%') AS all_prior_roster_snapshots
  `,[t.maps[0],t.start,t.id]);
  return result.rows[0];
}

export function screenFinal(t,probes,facts,displays,registry) {
  assert.deepEqual(probes.map(p=>p.kind).sort(),['league','map']);
  for (const p of probes) {
    const {original,url,from}=archiveQuery(t,p.kind);
    assert(p.id===t.id && p.original===original && p.url===url.href,'wrong archive scope');
    if (['prior_capture','no_index_entry'].includes(p.status)) {
      assert(p.http===200 && /^[a-f0-9]{64}$/.test(p.payloadSha256) && Array.isArray(p.records));
      assert.equal(p.records.length>0,p.status==='prior_capture');
      assert(p.records.every(r=>r.original===original && r.capturedAt>=from.toISOString() && r.capturedAt<t.start));
    }
  }
  const counts=['lineup_facts','preparations','all_prior_roster_snapshots'];
  assert(counts.every(k=>Number.isSafeInteger(facts[k]) && facts[k]>=0));
  const hits=displays.hits.filter(h=>h.id===t.id);
  const direct=registry.pandaScoreMeetingIds.includes(t.id) || registry.openDotaSeriesIds.includes(t.series) ||
    t.maps.some(m=>registry.mapIds.includes(m));
  const archiveEmpty=probes.every(p=>p.http===200 && p.status==='no_index_entry' && p.records?.length===0);
  const availability=counts.some(k=>facts[k]>0) || probes.some(p=>p.status==='prior_capture') ?
    'source_requires_review' : archiveEmpty ? 'no_prematch_evidence_found' : 'incomplete_source_check';
  const exposure=direct ? 'prior_registry_overlap' : hits.some(h=>h.kind==='placement_row') ?
    'hold_prior_placement_row' : hits.length ? 'hold_text_requires_review' : 'no_signal_in_checked_records';
  return {id:t.id,series:t.series,name:t.name,firstMap:t.maps[0],start:t.start,facts,probes,
    placementSignals:hits,exposure,availability,admitted:false};
}

async function capture(dir,accountsPath,historyPath) {
  const targets=candidates(accountsPath,historyPath),history=pinned(historyPath,historyHash);
  const displays=read(join(dir,'pc1-placement-screen.json'));
  assert(displays.sessions>0 && displays.outputs>0 && displays.malformed===0);
  const shared=await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  const client=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:8000});
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows:[clock]}=await client.query('SELECT transaction_timestamp() AS checked_at');
    const finals=[];
    for (const t of targets) {
      const probes=['league','map'].map(k=>read(join(dir,t.id+'-'+k+'.json')));
      finals.push(screenFinal(t,probes,await localFacts(client,t),displays,shared.inventory));
    }
    await client.query('COMMIT');
    return {format:'bo5-finalist-eligibility-v1',historyHash,accountsHash,checkedAt:clock.checked_at,
      displays,registryRevisions:shared.revisions,registryCheckedAt:shared.observedAt,
      pc2CompleteGlobalInventory:history.exposure.pc2CompleteGlobalInventory,finals,independentSeriesAdmitted:0};
  } finally {await client.end();}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,dir,accountsPath,historyPath,expectedHash]=process.argv.slice(2);
  const file=join(dir,'s3-09-bo5-six-final-eligibility.json');
  if (mode==='capture') {
    const report=await capture(dir,accountsPath,historyPath);
    writeFileSync(file,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  } else {
    assert(['review','record-hold'].includes(mode));
    const report=pinned(file,expectedHash);
    const targets=candidates(accountsPath,historyPath);
    const prior=pinned(historyPath,historyHash).exposure;
    assert.equal(report.format,'bo5-finalist-eligibility-v1');
    assert.equal(report.historyHash,historyHash);
    assert.equal(report.accountsHash,accountsHash);
    assert.deepEqual(report.registryRevisions,prior.revisions,'different exposure inventory requires a new review');
    // The parent stores meeting IDs for every match, series or map overlap in these same revisions.
    const frozen={pandaScoreMeetingIds:prior.sources.sharedRegistry,openDotaSeriesIds:[],mapIds:[]};
    const replay=targets.map((t,i)=>screenFinal(t,report.finals[i].probes,report.finals[i].facts,report.displays,frozen));
    assert.deepEqual(replay,report.finals);
    if (mode==='review') {
      console.log(JSON.stringify({verified:replay.length,admitted:replay.filter(t=>t.admitted).length}));
      process.exit(0);
    }
    const holds=report.finals.filter(t=>t.exposure==='hold_prior_placement_row');
    assert(holds.length);
    // Tournament standings can disclose the final series winner without revealing individual map outcomes.
    const keys=holds.flatMap(t=>[['opendota',t.series],['pandascore',t.id]].map(k=>JSON.stringify(k)));
    const snapshot=await exposureSnapshot('series-review',{bo5PlacementReview:expectedHash},fromKeys([],keys));
    const current=await sharedExposure(process.env.RESEARCH_DATABASE_URL,snapshot);
    assert(current.revisions.includes(sha(snapshot)));
    assert(holds.every(t=>current.inventory.openDotaSeriesIds.includes(t.series) && current.inventory.pandaScoreMeetingIds.includes(t.id)));
    console.log(JSON.stringify({snapshot:sha(snapshot),heldSeries:holds.length,revisions:current.revisions.length}));
  }
}
