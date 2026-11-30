import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pinned,sha} from './bo3-premier-details.mjs';
import {compareAdjustment} from './bo3-rematch-adjustment.mjs';

const sources={
  early:['.tools/s309-bo3-four-rematch-adjustment-r1.json','e5d20ddae4a575ce64e02ed2234c4789e70dc95bbe1333a0ed77dc2325e893b7'],
  late:['.tools/s309-bo3-rematch-adjustment-r1.json','c369ae163162381df6f57145f5cfa28dd605b7ac341c92899447ec4a5efab1ea'],
  picks:['.tools/s309-bo3-filtered-form-r1.json','388b1f780bc9a4894d116012beb84b969aadf54491fad24038ef7c878312a241'],
  temporal:['.tools/s309-bo3-temporal-form-r1.json','0c813173817a8653c55cdc7d12c70a4d22b010a24d4d37b2351c219a3f713f2a'],
  release:['docs/evidence/s3-09-bo3-v2-summary.json','3c27e1582d9a112e35e9ff83109f4f9c285d5f292aa4b1e70bb74df1f4039710']
};

const [out,...extra]=process.argv.slice(2);
assert(out && !extra.length,'expected a new output path');
const [early,late,picks,temporal,release]=await Promise.all(Object.values(sources).map(pin=>pinned(...pin)));
assert([early,late,picks,temporal].every(s=>s.purpose==='development_only' && s.independent===false && s.deployable===false));
assert.deepEqual(temporal.inputs.form,sources.picks);
const rows=[...early.rows,...late.rows];
const history=new Map(rows.map(r=>[r.id,r]));
assert.equal(rows.length,269);
assert.equal(history.size,rows.length);
const editions=Object.fromEntries([...Map.groupBy(rows,r=>r.league)].map(([league,group])=>[league,{
  ...compareAdjustment(group),withHistory:group.filter(r=>r.prior.length).length
}]));
for (const [league,result] of Object.entries(editions)) {
  const original=(early.byLeague[league]??late.editions[league]).all;
  assert.deepEqual([result.n,result.control,result.adjusted],[original.n,original.control,original.adjusted]);
}
assert.equal(Object.keys(editions).length,7);
const byId=new Map(picks.rows.map(r=>[r.id,r]));
assert.deepEqual(new Set([...byId.keys(),...picks.excluded]),new Set(late.rows.map(r=>r.id)));
assert.equal(picks.excluded.length+byId.size,late.rows.length);
assert.equal(picks.rows.length,byId.size);
assert.deepEqual(new Set(temporal.rows.map(r=>r.id)),new Set(byId.keys()));
assert.equal(temporal.rows.length,byId.size);
for (const t of temporal.rows) {
  const f=byId.get(t.id), h=history.get(t.id);
  assert(t.edition===f.edition && f.edition===h.league && t.cutoff===f.cutoff && f.cutoff===h.cutoff);
  assert(f.winner===h.winner && (f.winner==='A')===t.teamAWon);
  assert.equal(h.control,t.probability);
  assert.equal(f.elo,h.control>0.5?'A':h.control<0.5?'B':'tie');
}
assert.equal(temporal.rows.filter(r=>r.hasTraining).length,temporal.withTraining.raw.n);
const h2hEligible=early.passedDevelopmentCriterion && late.advanceToOtherDevelopmentEditions;
const formEligible=temporal.improvedOnBothLaterEditions;
assert.equal(release.status,'failed');
const report={format:'bo3-seven-candidate-decisions-v1',purpose:'development_summary',sources,editions,
  headToHead:{pooled:compareAdjustment(rows),early:early.overall,late:late.overall,
    improvedByPanel:[early.improvedEditions,late.improvedEditions],eligible:h2hEligible},
  picksOnly:{overall:picks.overall,byEdition:picks.editions,probabilityMetrics:null},
  formProbability:{tested:temporal.withTraining,folds:temporal.folds.map(f=>({
    edition:f.edition,trainingN:f.trainingIds.length,testN:f.testIds.length,metrics:f.metrics
  })),eligible:formEligible},
  previousIndependent:{status:release.status,coverage:release.coverage,overall:release.overall},
  recommendNewRegistration:h2hEligible||formEligible,deployable:false};
const body=JSON.stringify(report,null,2)+'\n';
await writeFile(out,body,{flag:'wx'});
console.log(sha(body),JSON.stringify(report.headToHead.pooled),JSON.stringify(editions));
