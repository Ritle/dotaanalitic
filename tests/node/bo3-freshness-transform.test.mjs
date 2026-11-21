import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { canonicalRow } from '../../tools/research/bo3-freshness-transform.mjs';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';

test('numeric canonical order reverses probability, outcome and the signed Elo difference together',()=>{
  const old={seriesId:'1',edition:'2',teamAId:'9',teamBId:'10',teamAWon:false,eloDifference:120,after:eloLink(120)};
  const kept=canonicalRow(old,'9007199254740992','9007199254740993');
  const swap=canonicalRow(old,'9007199254740993','9007199254740992');
  assert(kept.candidate>kept.map && kept.map>0.5);
  assert.equal(swap.teamAId,old.teamBId);assert.equal(swap.teamAWon,true);
  assert(Math.abs(swap.candidate+kept.candidate-1)<1e-12);
  assert.throws(()=>canonicalRow(old,'1','1'));
  assert.equal(canonicalRow({...old,after:0.5,eloDifference:0},'2','1').candidate,0.5);
});
test('three probability recipes use identical whole series, labels, cohorts and two chronological halves',async()=>{
  const load=async name=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-freshness-'+name+'.json',import.meta.url)));
  const r=await load('series-transform'),prior=await load('quality'),a=r.assessment,byId=new Map(prior.rows.map(v=>[v.seriesId,v]));
  assert.equal(r.evaluated,byId.size);assert.equal(r.denominator,prior.denominator);
  assert.deepEqual(r.rows.map(v=>v.seriesId).sort(),[...byId.keys()].sort());
  for(const x of r.rows) {
    const old=byId.get(x.seriesId);
    assert.equal(x.featureSha256,old.afterFeatureSha256);assert.equal(x.teamAWon,x.swapped?!old.teamAWon:old.teamAWon);
    assert(Math.abs(x.map-(x.swapped?1-old.after:old.after))<1e-12);
    assert(Math.abs(x.candidate-(3*x.map**2-2*x.map**3))<1e-12);assert.equal(x.constant,0.5);
  }
  assert.equal(a.model.correct,a.map.correct);assert.equal(a.constant.ties,r.evaluated);
  assert.deepEqual(a.halves.map(h=>h.n),[Math.floor(r.evaluated/2),Math.ceil(r.evaluated/2)]);
  for(const [k,field] of [['model','candidate'],['map','map'],['constant','constant']]) {
    assert.equal(a[k].n,r.evaluated);
    const brier=r.rows.reduce((s,x)=>s+(x[field]-Number(x.teamAWon))**2,0)/r.evaluated;
    assert(Math.abs(brier-a[k].brier)<1e-12);
  }
  assert.equal(r.bootstrap.pairedDraws,10000);assert.equal(r.activated,false);assert.equal(r.independent,false);
});
