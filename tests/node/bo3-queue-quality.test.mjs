import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { verifiedWinner } from '../../tools/research/bo3-queue-quality.mjs';
import { compare } from '../../tools/research/bo3-gap-comparison.mjs';

const times=i=>new Date(Date.UTC(2025,1,1,i)).toISOString();
const scores=['B','A','B'];
const games=scores.map((winner,i)=>({mapId:String(i+1),startedAt:times(2*i),completedAt:times(2*i+1),winner}));
const row={seriesId:'42',teamAId:'A',teamBId:'B',mapIds:['1','2','3'],
  scenario:{targetMatchId:'1',cutoffAtUs:String(BigInt(Date.parse(times(0)))*1000n)}};
const label={seriesId:'42',status:'verified',maps:games.toReversed(),score:[1,2],teamAWon:false};
test('BO3 evaluation follows the registered team orientation and first-map cutoff',()=>{
  assert.equal(verifiedWinner(row,label),false);
  assert.equal(verifiedWinner({...row,teamAId:'B',teamBId:'A'},{...label,score:[2,1],teamAWon:true}),true);
  assert.throws(()=>verifiedWinner({...row,scenario:{...row.scenario,targetMatchId:'2'}},label));
  assert.throws(()=>verifiedWinner(row,{...label,teamAWon:true}));
});
test('incomplete, duplicate, post-clinch, overlapping or foreign map outcomes are rejected',()=>{
  for(const maps of [games.slice(0,2),[games[0],games[0],games[2]],
    games.map(g=>({...g,winner:'B'})),games.map((g,i)=>i===1?{...g,startedAt:times(0)}:g),
    games.map((g,i)=>i===2?{...g,winner:'C'}:g)]) {
    assert.throws(()=>verifiedWinner({...row,mapIds:maps.map(g=>g.mapId)},{...label,maps}));
  }
});
test('paired quality uses the frozen previous probabilities on exactly the covered series',async()=>{
  const load=async name=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-'+name+'.json',import.meta.url)));
  const q=await load('queue-quality'),c=await load('queue-coverage'),prev=await load('gap-comparison');
  const ids=rows=>rows.map(r=>r.seriesId).sort();
  assert.deepEqual(ids(q.rows),ids(c.rows.filter(r=>r.full.featureStatus==='ready')));
  assert.equal(new Set(ids([...q.rows,...q.excluded])).size,q.denominator);
  assert.equal(q.rows.length+q.excluded.length,q.denominator);
  const prior=new Map(prev.rows.map(r=>[r.seriesId,r]));
  for(const r of q.rows) {
    assert.equal(r.before,prior.get(r.seriesId).after);
    assert.equal(r.teamAWon,prior.get(r.seriesId).teamAWon);
    assert.equal(r.after,1/(1+10**(-r.eloDifference/400)));
  }
  assert.equal(q.excluded.filter(r=>r.status==='no_registered_scenario').length,c.missingScenario);
  assert.deepEqual(q.paired,compare(q.rows));assert.equal(q.neutral.brier,0.25);
  assert.equal(q.paired.after.reliability.reduce((n,b)=>n+b.n,0),q.rows.length);
});
