import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {screenExposure} from '../../tools/research/dl30-swiss-h2-retrospective-screen.mjs';
import {dl30Revision, dl30Reservation, reservedInventory, tagSharedReview, tagRegisteredInventory}
  from '../../tools/research/dl30-playoff-exposure.mjs';
import {buildSnapshot} from '../../tools/research/register-dl30-playoff-exposure.mjs';

const read = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-dl30-playoff-'+name+'.json',import.meta.url)));
const {results} = await read('review');
const {inventory} = await read('exposure');
const empty = {mapIds:[], openDotaSeriesIds:[], pandaScoreMeetingIds:[]};
const at = '2026-12-11T03:09:06.246Z';
const reserved = results.slice(6);
const tag = (other=empty, r4=empty) => tagSharedReview(inventory,other,r4);
const scope = (source, rows=reserved) => reservedInventory(source,dl30Reservation,at,rows);
function blocked(source) {
  const sets = Object.fromEntries(Object.keys(empty).map(k=>[k,new Set(source[k])]));
  return results.filter(r=>screenExposure({...r,meetingId:r.slot},sets).status==='excluded_whole_series').map(r=>r.slot);
}

test('published revision contains only canonical IDs and digests, new selection retains every exclusion',async()=>{
  const text = await buildSnapshot(), doc = JSON.parse(text);
  assert.equal(sha(text),dl30Revision);
  assert.deepEqual(doc.inventory,inventory);
  assert.deepEqual(Object.keys(doc),['format','producer','codeSha256','inputs','inventory']);
  assert(Object.values(doc.inputs).every(value=>/^[a-f0-9]{64}$/.test(value)));
  assert.equal(blocked(doc.inventory).length,13);
  assert.equal(blocked(tag()).length,13);
  assert.equal(blocked(scope(inventory)).length,13);
});

test('only the exact seven prior H2 slots can be checked, even on partial replay',()=>{
  const source = tag();
  const adjusted = scope(source);
  assert.deepEqual(blocked(adjusted),results.slice(0,6).map(r=>r.slot));
  assert.deepEqual(Object.keys(empty).map(k=>inventory[k].length-adjusted[k].length),[17,7,7]);
  assert.equal(blocked(scope(source,[reserved[0]])).length,12);
  assert.equal(blocked(source).length,13);
  assert.throws(()=>reservedInventory(source,'0'.repeat(64),at,reserved),/reservation/);
  assert.throws(()=>reservedInventory(source,dl30Reservation,'2026-12-11T03:09:06.247Z',reserved),/reservation/);
  assert.throws(()=>scope({...source,dl30H2:{...source.dl30H2,revision:'0'.repeat(64)}}),/revision/);
  assert.throws(()=>scope({...source,dl30H2:{...source.dl30H2,clearSlots:'1847942'}}),/invalid_clear_slots/);
  assert.throws(()=>scope({...source,mapIds:[]}),/incomplete_dl30_inventory/);
  for (const change of [{slot:results[0].slot},{seriesId:reserved[1].seriesId},
    {mapIds:reserved[0].mapIds.toReversed()},{mapIds:reserved[0].mapIds.slice(1)}]) {
    assert.throws(()=>scope(source,[{...reserved[0],...change}]),/binding/);
  }
});

test('any other revision or r4 hit blocks its entire series in each provider namespace',()=>{
  const [row] = reserved;
  for (const hit of [{mapIds:[row.mapIds[1]]},{openDotaSeriesIds:[row.seriesId]},{pandaScoreMeetingIds:[row.slot]}]) {
    const conflict = {...empty,...hit};
    for (const source of [tag(conflict),tag(empty,conflict)]) {
      const current = scope(source);
      assert.deepEqual(blocked(current),results.slice(0,7).map(r=>r.slot));
      assert(row.mapIds.every(id=>current.mapIds.includes(id)));
    }
  }
  assert.equal(blocked(scope(tag({...empty,mapIds:[row.slot]}))).length,6);
});

test('registry lookup scopes all three namespaces and preserves other revisions on a fresh replay',async()=>{
  const slots = reserved.map(r=>r.slot);
  const receipt = {sha256:dl30Reservation,storedAt:at,data:{slots,registryRevisions:['a']}};
  const db = {async query(sql,[revision,ids]) {
    assert.equal(revision,dl30Revision);
    assert.deepEqual(ids,{mapIds:reserved.flatMap(r=>r.mapIds),openDotaSeriesIds:reserved.map(r=>r.seriesId),
      pandaScoreMeetingIds:slots});
    return {rows:[{field:'mapIds',item:reserved[0].mapIds[0]},
      {field:'openDotaSeriesIds',item:reserved[1].seriesId},{field:'pandaScoreMeetingIds',item:slots[2]}]};
  }};
  const read = revisions=>tagRegisteredInventory(db,receipt,{revisions},inventory,empty);
  assert.equal(await read(['a']),inventory);
  const current = await read(['a',dl30Revision,'later']);
  assert.deepEqual(current.dl30H2.clearSlots,slots.slice(3));
  assert.equal(blocked(scope(current)).length,9);
  receipt.data.registryRevisions.push(dl30Revision);
  await assert.rejects(read([dl30Revision]),/exposure_predates_reservation/);
});
