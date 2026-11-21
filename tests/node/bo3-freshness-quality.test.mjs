import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { changedPick } from '../../tools/research/bo3-freshness-quality.mjs';

test('favorite changes follow the team ID and result even when the labels are swapped',()=>{
  const r={edition:'1',seriesId:'2',teamAId:'30',teamBId:'10',teamAWon:false,before:0.75,after:0.25};
  const c=changedPick(r);
  assert.deepEqual(c,{edition:'1',seriesId:'2',from:'30',to:'10',winner:'10',effect:'corrected'});
  assert.deepEqual(changedPick({...r,teamAId:'10',teamBId:'30',teamAWon:true,before:0.25,after:0.75}),c);
  assert.equal(changedPick({...r,teamAWon:true}).effect,'new_error');
  assert.equal(changedPick({...r,before:0.5}).effect,'tie_resolved');
  assert.equal(changedPick({...r,after:0.5}).effect,'became_tie');
  assert.equal(changedPick({...r,before:0.125}),null);
});

test('paired histories share the entire cohort and the verified labels; cohorts and tournament totals reconcile',async()=>{
  const load=async slug=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-'+slug+'.json',import.meta.url)));
  const q=await load('freshness-quality'),prior=await load('queue-quality'),actual=await load('freshness-actual');
  const old=new Map(prior.rows.map(r=>[r.seriesId,r])),fresh=new Map(actual.rows.map(r=>[r.seriesId,r]));
  assert.deepEqual(q.rows.map(r=>r.seriesId).sort(),[...old.keys()].sort());
  for(const r of q.rows) {
    assert.equal(r.before,old.get(r.seriesId).after);
    assert.equal(r.after,1/(1+10**(-r.eloDifference/400)));
    assert.equal(r.afterFeatureSha256,fresh.get(r.seriesId).featureSha256);
    assert.equal(r.teamAWon,old.get(r.seriesId).teamAWon);
  }
  assert.deepEqual(q.changes,q.rows.map(changedPick).filter(Boolean));
  assert.equal(q.evaluated+q.exclusions,q.denominator);
  for(const key of ['before','after']) {
    const total=q.registeredOrder[key];
    for(const field of ['n','correct','ties']) {
      assert.equal(Object.values(q.editions).reduce((s,e)=>s+e[key][field],0),total[field]);
      assert.equal(q.improvedHistory[key][field]+q.sameLatestMaps[key][field],total[field]);
    }
    assert.equal(q.favorite[key].wins,total.correct);
    assert.equal(q.favorite[key].n,total.n-total.ties);
  }
});
