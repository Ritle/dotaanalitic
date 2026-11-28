import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {recentForm,summarize} from './bo5-recent-form.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {evaluateRollingStudy} from './bo3-rolling-development.mjs';

const parent = 'docs/evidence/s3-09-bo3-rolling-development.json';
const parentSha = 'c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02';
const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
const methods = ['eloFavorite','playerFavorite','fiveFavorite'];

function observeForm(maps,updates,target,reasons,control) {
  if (control.difference===null) return null;
  const form=recentForm(target);
  const checked=replayRolling(maps,updates,target,reasons,'per_map',form.observe);
  assert.deepEqual(checked,control,'changed control or history');
  return {eloFavorite:checked.difference===0?'tie':checked.difference>0?'A':'B',...form.finish()};
}

export function comparePolicies(rows) {
  function score(selected,policy) {
    return summarize(selected.map(r=>({id:r.seriesId,winner:r.winner,...r[policy]})));
  }
  const primary=rows.filter(r=>r.baseline);
  assert(primary.every(r=>r.conditional),'lost primary series under conditional policy');
  const added=rows.filter(r=>!r.baseline && r.conditional);
  const shared=primary.filter(r=>['baseline','conditional'].every(k=>
    methods.every(m=>['A','B'].includes(r[k][m]))));
  return {played:rows.length,primary:score(primary,'baseline'),conditionalSameSeries:score(primary,'conditional'),
    sharedAcrossPolicies:{baseline:score(shared,'baseline').all,conditional:score(shared,'conditional').all,n:shared.length},
    additionalOnly:score(added,'conditional')};
}

async function evaluate() {
  assert.equal(sha(await readFile(parent)),parentSha);
  const observations=new Map();
  const study=await evaluateRollingStudy(({row,target,maps,conditional,reasons})=>{
    const key=row.edition+'/'+row.nodeId;
    assert(!observations.has(key));
    observations.set(key,{cutoffAtUs:target.cutoffAtUs,firstMap:target.targetMatchId,
      winner:row.teamAWon?'A':'B',baseline:observeForm(maps,[],target,reasons,row.baseline),
      conditional:observeForm(maps,conditional,target,reasons,row.conditional)});
  });
  assert.equal(sha(JSON.stringify(study,null,2)+'\n'),parentSha,'whole study replay');
  const rows=study.rows.map(row=>({edition:row.edition,nodeId:row.nodeId,seriesId:row.seriesId,
    baselineReasons:row.baseline?.reasons??row.reasons,conditionalReasons:row.conditional?.reasons??row.reasons,
    ...observations.get(row.edition+'/'+row.nodeId)}));
  const summary=comparePolicies(rows);
  assert.equal(summary.primary.n,study.pooled.paired);
  assert.equal(summary.primary.all.eloFavorite.correct,study.pooled.pairedScores.baseline.correct);
  assert.equal(summary.conditionalSameSeries.all.eloFavorite.correct,study.pooled.pairedScores.conditional.correct);
  assert.equal(summary.additionalOnly.n,study.pooled.newCoverage.n);
  const editions=Object.fromEntries(Object.keys(study.editions).map(id=>[id,comparePolicies(rows.filter(r=>r.edition===id))]));
  return {format:'bo3-recent-form-development-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'b77d803',parent,parentSha,inputs:study.inputs,availability:study.availability,
    formPolicyCommit:'04605f4',summary,editions,rows};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new report path');
  const bytes=JSON.stringify(await evaluate(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
