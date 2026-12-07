import assert from 'node:assert/strict';
import test from 'node:test';
import {checkCatalogue,reconcileSections} from '../../tools/research/close-bo3-tier-calendar.mjs';

const row=['Edition','2026-01-03','2026-01-04'];
const entry={name:row[0],start:row[1],end:row[2]};
test('requires a one-to-one calendar match including both dates',()=>{
  reconcileSections([row],[entry]);
  assert.throws(()=>reconcileSections([row,row],[entry,entry]),/Duplicate/);
  assert.throws(()=>reconcileSections([row],[{...entry,end:'2026-01-05'}]),/dates differ/);
  assert.throws(()=>reconcileSections([],[entry]),/dates differ/);
});

test('counts editions across the year boundary only once and rejects missing pages',()=>{
  const rows=[{id:1,begin:'2026-10-10',end:'2026-12-01'}];
  const earlier=[{id:2,begin:'2025-12-20',end:'2026-01-02'}];
  const part=rows=>({rows,total:rows.length,pages:[{count:rows.length}]});
  const catalog={start:'2026-01-01',cutoff:'2026-11-23T12:42:00Z',parts:[part(rows),part(earlier)]};
  assert.equal(checkCatalogue(catalog).length,2);
  assert.throws(()=>checkCatalogue({...catalog,parts:[part(rows),part([{...earlier[0],id:1}])]}),/Duplicate/);
  assert.throws(()=>checkCatalogue({...catalog,parts:[{...part(rows),pages:[]},part(earlier)]}),/pagination/);
});
