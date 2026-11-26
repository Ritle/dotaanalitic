import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {assessSynthetic,frozenSpec} from '../../tools/research/direct-elo-bo3-assessment.mjs';
import {bindAssessment,encode,makeFixture,preparePlan,sha} from '../../tools/research/registered-bo3-fixture.mjs';

const spec=await frozenSpec();
const planFor=f=>preparePlan(f.inventory,f.features,sha(f.outcomes),'a'.repeat(64),spec);
const bind=(plan,f)=>bindAssessment(plan,f.inventory,f.features,f.outcomes,spec);
function edit(bytes,change) {
  const doc=JSON.parse(bytes);
  change(doc.rows);
  return encode(doc);
}

test('the shared terminal report reproduces offline from the registered fixture and frozen adapter',async()=>{
  const root=new URL('../../',import.meta.url);
  const bytes=await readFile(new URL('docs/evidence/s3-09-registered-bo3-rehearsal.json',root));
  const report=JSON.parse(bytes);
  const files=makeFixture();
  const adapter=['run-registered-bo3.mjs','registered-bo3-fixture.mjs','registered-bo3-journal.mjs'];
  const graph=await Promise.all(adapter.map(async name=>[name,sha(await readFile(new URL('tools/research/'+name,root)))]));
  const plan=preparePlan(files.inventory,files.features,sha(files.outcomes),sha(encode(graph)),spec);
  assert.equal(report.planSha256,sha(encode(plan)));
  assert.deepEqual(report.plan,plan);
  const input=bind(plan,files);
  assert.deepEqual(report.evaluation,{...await assessSynthetic(input),inputSha256:sha(encode(input)),manifestSha256:plan.manifestSha256});
});

test('one sealed cohort binds 400 scored series and keeps the unscored series in the denominator',()=>{
  const files=makeFixture(),plan=planFor(files),input=bind(plan,files);
  assert.equal(input.rows.length,401);
  assert.equal(input.rows.filter(r=>r.status==='ready').length,400);
  assert.deepEqual(input.rows.at(-1),{seriesId:'401',editionId:'1',status:'unavailable',reason:'INSUFFICIENT_PLAYER_HISTORY'});
  assert.equal(input.rows[0].teamAWon,false);
  assert.equal(input.rows[1].teamAWon,true);
  assert(!files.inventory.includes('teamAWon') && !files.features.includes('winnerTeamId'));
});

test('even internally valid changed bytes cannot replace any of the registered sources',()=>{
  const files=makeFixture(),plan=planFor(files);
  for(const name of Object.keys(files)) {
    const modified={...files,[name]:Buffer.concat([files[name],Buffer.from(' ')])};
    assert.throws(()=>bind(plan,modified));
  }
});

test('registration rejects a missing series, switched teams, duplicate maps, cutoff and known development editions',()=>{
  for(const [name,change] of [
    ['features',rows=>rows.pop()],['features',rows=>{rows[0].seriesId='9999';}],
    ['features',rows=>{rows[0].teamAId='102';}],['features',rows=>{rows[0].seriesId=rows[1].seriesId;}],
    ['inventory',rows=>{rows[0].mapIds[1]=rows[1].mapIds[0];}],
    ['inventory',rows=>{rows[0].completedAt=spec.scope.completedBefore;}],
    ['inventory',rows=>{rows[0].editionId='17765';}]
  ]) {
    const f=makeFixture();
    f[name]=edit(f[name],change);
    assert.throws(()=>planFor(f));
  }
});

test('a pinned outcome receipt still needs the exact series, sides, native maps and valid terminal score',()=>{
  for(const change of [rows=>rows.pop(),rows=>{rows[0].seriesId=rows[1].seriesId;},
    rows=>{rows[0].editionId='42';},rows=>{rows[0].teamBId='103';},
    rows=>{rows[0].maps.reverse();},rows=>{rows[0].maps[0].winnerTeamId='103';},
    rows=>{rows[0].maps[1].winnerTeamId='101';},rows=>{rows[1].maps[1].winnerTeamId=rows[1].maps[0].winnerTeamId;}
  ]) {
    const f=makeFixture();
    f.outcomes=edit(f.outcomes,change);
    assert.throws(()=>bind(planFor(f),f));
  }
});
