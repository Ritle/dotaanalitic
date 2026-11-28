import assert from 'node:assert/strict';
import test from 'node:test';
import {unifiedReport} from '../../tools/research/bo5-unified-evaluation.mjs';

const meeting = (id,league,p) => ({id,league,teamAId:'31',teamBId:'32',teamAWon:true,
  start:'2026-01-01T01:00:00Z',firstMap:id+'01',researchSeriesProbability:p});
const baseline = rows=>rows.map(row=>({...row,seriesProbability:row.researchSeriesProbability}));

test('main and qualifier comparisons use the same scored meetings for the neutral benchmark',()=>{
  const rows = [meeting('1','19089',0.7),meeting('2','19089',null),meeting('3','19099',0.5)];
  const {groups,comparison} = unifiedReport(baseline(rows).map(r=>({...r,seriesProbability:null})),rows);
  assert.deepEqual(comparison.gained.ids,['1','3']);
  assert.equal(groups.all.series,3);
  assert.equal(groups.qualifiers.series,2);
  assert.equal(groups.qualifiers.evaluated.n,1);
  assert.equal(groups.qualifiers.neutral.n,1);
  assert.equal(groups.qualifiers.evaluated.accuracy,1);
  assert.equal(groups.mainEvents.evaluated.ties,1);
  assert.equal(groups.all.neutral.brier,0.25);
  assert.equal(groups.all.neutral.logLoss,Math.log(2));
  assert.equal(groups.all.neutral.accuracy,null);
});

test('an unknown edition requires classification, and an empty group has no observed rate',()=>{
  const row = meeting('2','19719',0.4);
  assert.throws(()=>unifiedReport(baseline([row]),[{...row,league:'123'}]),/unclassified/);
  const group = unifiedReport(baseline([row]),[row]).groups.qualifiers;
  assert.equal(group.evaluated.accuracy,null);
  assert.equal(group.neutral.brier,null);
});
