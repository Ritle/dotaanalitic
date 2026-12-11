import {afterAll,beforeAll,expect,it} from 'vitest';
import pg from 'pg';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {sha} from '../../../tools/research/exposure-ledger-core.mjs';
import {exposureSnapshot,sharedExposure} from '../../../tools/research/shared-exposure.mjs';
import {registerUnrevealedCohort} from '../../../tools/research/register-unrevealed-cohort.mjs';

let database: Awaited<ReturnType<typeof testDatabase>>;
let client: pg.Client;
const empty = {mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]};
const reviewedAt = '2020-01-03T00:00:00.000Z';
async function store(data:unknown) {
  const body = Buffer.from(JSON.stringify(data));
  const digest = sha(body);
  await client.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[digest,body]);
  return digest;
}
async function pcReport(mapIds:string[],capturedAt=reviewedAt) {
  return store({format:'series-exposure-review-v1',capturedAt,completeGlobalInventory:false,registrationAllowed:false,
    mapIds,seriesKeys:[],summary:{maps:mapIds.length,openDotaSeries:0,pandaScoreSeries:0},
    database:{maps:mapIds.length,openDotaSeries:0,pandaScoreSeries:0,projectionSha256:sha(JSON.stringify(mapIds))}});
}
const row = {editionId:'11',meetingId:'100',seriesId:'200',mapIds:['300','301'],bestOf:3,
  firstStartedAt:'2020-01-02T10:00:00.000Z',review:'unrevealed'};
async function fixture() {
  const targets = [row,{...row,meetingId:'101',seriesId:'201',mapIds:['302','303']},
    {...row,meetingId:'102',seriesId:null,mapIds:[],review:'unknown'},
    {...row,meetingId:null,seriesId:'204',mapIds:[]},
    {...row,meetingId:'103',seriesId:'203',mapIds:['306']}];
  const common = {format:'unrevealed-conditional-cohort-review-v1',reviewedAt,editionIds:['11'],targets,
    fromInclusive:'2020-01-01T00:00:00.000Z',untilExclusive:'2020-01-04T00:00:00.000Z',
    metadataSha256:await store({syntheticMetadata:true})};
  async function binding(mode:string) {
    const review = {...common,mode,evaluationPolicySha256:await store({testPolicy:mode}),
      candidateManifestSha256:await store({testModel:mode})};
    return {reviewSha256:await store(review),codeManifestSha256:await store({testCode:mode})};
  }
  const {revisions} = await sharedExposure(database.url);
  return {format:'unrevealed-cohort-registration-v1',cohortKey:'test-both',registryRevisions:revisions,
    pcReports:{pc1:await pcReport([]),pc2:await pcReport(['303'])},
    models:{bo3:await binding('bo3'),draft_lab_h2:await binding('draft_lab_h2')}};
}
beforeAll(async()=>{
  database=await testDatabase();
  client=new pg.Client({connectionString:database.url});
  await client.connect();
  await sharedExposure(database.url,await exposureSnapshot('series-review',{synthetic:sha('fixture')},
    {...empty,openDotaSeriesIds:['203']}));
},120000);
afterAll(async()=>{ await client?.end(); await database?.close(); });

it('freezes both models on the server, excludes siblings and returns one receipt to concurrent callers',async()=>{
  const request = await fixture();
  const register=()=>registerUnrevealedCohort(database.url,request);
  const before = (await client.query('SELECT clock_timestamp() AS t')).rows[0].t;
  const [one,two] = await Promise.all([register(),register()]);
  const after = (await client.query('SELECT clock_timestamp() AS t')).rows[0].t;
  expect(two).toEqual(one);
  expect(Date.parse(one.registeredAt)).toBeGreaterThanOrEqual(before.getTime());
  expect(Date.parse(one.registeredAt)).toBeLessThanOrEqual(after.getTime());
  for (const cohort of [one.report.cohorts.bo3,one.report.cohorts.draft_lab_h2]) {
    expect(cohort.rows.map((r:{decision:string})=>r.decision)).toEqual([
      'conditional_candidate','excluded_whole_series','awaiting_exposure_review','awaiting_meeting_binding','excluded_whole_series']);
  }
  expect(one.report.scoringAllowed).toBe(false);
  expect((await client.query('SELECT count(*)::int AS n FROM research_cohort_claims')).rows[0].n).toBe(8);
  await expect(registerUnrevealedCohort(database.url,{...request,models:{bo3:request.models.bo3}})).rejects.toThrow('cohort_key_already_bound');
  await expect(registerUnrevealedCohort(database.url,{...request,cohortKey:'overlap'})).rejects.toMatchObject({code:'23505'});
  expect((await client.query("SELECT * FROM research_cohort_receipts WHERE cohort_key='overlap'")).rowCount).toBe(0);
  await sharedExposure(database.url,await exposureSnapshot('draft-lab-review',{synthetic:sha('later')},{...empty,mapIds:['300']}));
  expect(await register()).toEqual(one);
  await expect(registerUnrevealedCohort(database.url,{...request,cohortKey:'stale'})).rejects.toThrow('registry_revisions_changed');
});

it('fails closed on missing versions, incomplete peer evidence and inconsistent paired membership',async()=>{
  const req = {...await fixture(),cohortKey:'invalid-bindings'};
  const run=(input:unknown)=>registerUnrevealedCohort(database.url,input);
  await expect(run({...req,pcReports:{pc1:req.pcReports.pc1,pc2:req.pcReports.pc1}})).rejects.toThrow('distinct_pc_reports_required');
  await expect(run({...req,pcReports:{...req.pcReports,pc1:await pcReport([],'2020-01-02T00:00:00.000Z')}})).rejects.toThrow('pc_inventory_predates_review');
  await expect(run({...req,models:{bo3:{...req.models.bo3,codeManifestSha256:sha('absent')}}})).rejects.toThrow('missing_frozen_input');
  const {rows:[artifact]}=await client.query('SELECT body FROM research_artifacts WHERE sha256=$1',[req.models.draft_lab_h2.reviewSha256]);
  const changed=JSON.parse(artifact.body);
  changed.targets.shift();
  const reviewSha256=await store(changed);
  await expect(run({...req,models:{...req.models,draft_lab_h2:{...req.models.draft_lab_h2,reviewSha256}}})).rejects.toThrow('paired_model_selection_differs');
  expect((await client.query('SELECT 1 FROM research_cohort_receipts WHERE cohort_key=$1',[req.cohortKey])).rowCount).toBe(0);
});

it('checks a concurrent disclosure at commit before registering a separate H2 selection',async()=>{
  const req = await fixture();
  const request = {...req,cohortKey:'test-h2-only',models:{draft_lab_h2:req.models.draft_lab_h2}};
  const snapshot = await exposureSnapshot('series-review',{synthetic:sha('concurrent')},{...empty,mapIds:['301']});
  await client.query('BEGIN');
  let pending;
  try {
    await client.query('INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2)',[sha(snapshot),snapshot]);
    pending = expect(registerUnrevealedCohort(database.url,request)).rejects.toThrow('registry_revisions_changed');
    await client.query('COMMIT');
  } finally { if (!pending) await client.query('ROLLBACK'); }
  await pending;
  const current = await sharedExposure(database.url);
  const receipt = await registerUnrevealedCohort(database.url,{...request,registryRevisions:current.revisions});
  expect(Object.keys(receipt.report.cohorts)).toEqual(['draft_lab_h2']);
  expect(receipt.report.cohorts.draft_lab_h2.rows[0].decision).toBe('excluded_whole_series');
  await expect(client.query('UPDATE research_cohort_receipts SET registered_at=clock_timestamp() WHERE cohort_key=$1',
    [request.cohortKey])).rejects.toThrow('Immutable');
});
