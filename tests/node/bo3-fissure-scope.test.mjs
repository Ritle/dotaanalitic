import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';
import { reviewSeriesRegistration } from '../../tools/research/review-series-registration.mjs';

const read = path => readFile(new URL('../../'+path,import.meta.url));
const report = JSON.parse(await read('docs/evidence/s3-09-bo3-fissure-january-2027.json'));

test('January catalogue checks cover the four relevant leagues and the date window across Dota 2', () => {
  const { queries } = report;
  const window = '2027-01-08T00:00:00Z,2027-01-19T00:00:00Z';
  const leagues = queries.slice(0,2).flatMap(q=>q.rows).filter(r=>/fissure|pari universe/i.test(r.name));
  assert.deepEqual(leagues.map(r=>r.id).sort(),['5251','5336','5383','5567']);
  const expected = [
    ['/dota2/leagues','search[name]','FISSURE'], ['/dota2/leagues','search[name]','PARI'],
    ...leagues.map(r=>['/leagues/'+r.id+'/series','filter[year]','2027']),
    ['/dota2/series','range[begin_at]',window], ['/dota2/tournaments','range[begin_at]',window],
    ['/dota2/matches/upcoming','range[scheduled_at]',window],
  ];
  assert.equal(queries.length,expected.length);
  for (const [i,q] of queries.entries()) {
    const url = new URL(q.url), [path,key,value] = expected[i];
    assert.equal(url.origin+url.pathname,'https://api.pandascore.co'+path);
    assert.equal(url.searchParams.get(key),value);
    assert.equal(q.httpStatus,200);
    assert.equal(q.hasNextPage,false);
    assert.equal(q.total,q.rows.length);
    assert(Date.parse(q.fetchedAt)<=Date.parse(report.asOf));
    if (i>=2) {
      assert.equal(q.total,0);
      assert.equal(q.sha256,sha('[]'));
    }
  }
});

test('a calendar window and general lobby options cannot increase registered BO3 capacity',async()=>{
  const bytes = await read(report.plan.path);
  assert.equal(sha(bytes),report.plan.sha256);
  const plan = JSON.parse(bytes);
  assert(!plan.editions.some(e=>/fissure/i.test(e.name)));
  assert.deepEqual(report.organizer.rulebook.lobbySeriesOptions,[1,2,3,5]);
  assert.deepEqual(report.assessment,{mainEditionId:null,mainStageIds:[],tier1Verified:false,
    confirmedSeriesFormat:null,plannedBo3:null,includedInPlan:false});
  const policy = JSON.parse(await read('tools/research/series-validation-policy.json'));
  const run = () => reviewSeriesRegistration(plan,policy,report.asOf);
  if (process.version !== 'v22.15.0' || process.platform !== 'win32' || process.arch !== 'x64') {
    await assert.rejects(run(),/direct Elo replay requires/);
    return;
  }
  const result = await run();
  for (const [key,value] of Object.entries(report.gate)) assert.deepEqual(result[key],value);
  assert.equal(result.plannedBo3.total,90);
  assert.equal(result.collectionAllowed,false);
});
