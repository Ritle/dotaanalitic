import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

test('frozen BO3 registration keeps every played series and gives only eligible rows first-map inputs',async()=>{
  const data=await readFile(new URL('../../docs/evidence/s3-09-wallachia-bo3-registration.json',import.meta.url));
  assert.equal(createHash('sha256').update(data).digest('hex'),'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c');
  const report=JSON.parse(data);
  const selected=report.rows.filter(r=>r.included);
  assert.equal(report.status,'registered');
  assert.equal(report.targetLabelsOpened,0);
  assert.equal(report.activationAllowed,false);
  assert.equal(report.rows.length,138);
  assert.deepEqual(report.window.editionIds.map(id=>selected.filter(r=>r.edition===id).length),[35,38,38]);
  assert.equal(new Set(selected.flatMap(r=>r.mapIds)).size,270);
  for (const row of report.rows) {
    assert(!Object.hasOwn(row,'winner') && !Object.hasOwn(row,'teamAWon'));
    if (!row.included) {assert(row.reasons.length && !Object.hasOwn(row,'eloDifference')); continue;}
    assert(BigInt(row.teamAId)<BigInt(row.teamBId));
    assert.equal(BigInt(row.scenario.cutoffAtUs),BigInt(Date.parse(row.cutoffAt))*1000n);
    assert.equal(new Set([...row.scenario.teamA,...row.scenario.teamB].map(p=>p.accountId)).size,10);
    assert(Number.isFinite(row.eloDifference));
  }
});
