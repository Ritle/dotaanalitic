import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sha} from './exposure-ledger-core.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

export const dl30Reservation = 'bfb0d70269f2e63f23b7bad3db775502ef49cff718bafbb4bb5802ea58c766cc';
export const dl30Revision = '404e280d6de577a93cc7653e37da4579a6b9cdc749e83af346a111a64e78d7b4';
export const reviewSha = '96933df71f3fce11b2e1b3439e531b3f7b1f91f8f780df0e765a5996376196fe';
export const reservedAt = '2026-12-11T03:09:06.246Z';
const slots = ['1847942','1847943','1847944','1847945','1847946','1847947','1847962'];
const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];

export function reviewedBindings() {
  const bytes = readFileSync(new URL('../../docs/evidence/s3-09-dl30-playoff-review.json',import.meta.url));
  assert.equal(sha(bytes),reviewSha,'dl30_review_changed');
  return JSON.parse(bytes).results.map(({slot,seriesId,mapIds,firstAt})=>({slot,seriesId,mapIds,firstAt}));
}

function reservedBindings() {
  const rows = reviewedBindings().filter(row=>slots.includes(row.slot));
  assert.deepEqual(rows.map(row=>row.slot),slots,'dl30_reservation_slots_changed');
  assert(rows.every(row=>Date.parse(reservedAt)<Date.parse(row.firstAt)),'reservation_after_actual_start');
  return rows;
}

// Keep the full union on disk. A second observation of even one map revokes the
// exception for its whole series. This includes the offline r4 baseline.
export function tagSharedReview(inventory,other,r4) {
  const sets = Object.fromEntries(fields.map(k=>[k,new Set([...other[k],...r4[k]])]));
  const clearSlots = reservedBindings().filter(row=>
    screenExposure({...row,meetingId:row.slot},sets).status==='no_known_overlap').map(row=>row.slot);
  return {...inventory,dl30H2:{revision:dl30Revision,reservation:dl30Reservation,clearSlots}};
}

// Called within the same repeatable-read transaction as readSharedExposure.
// Retain duplicate hits from every other revision, including later additions.
export async function tagRegisteredInventory(db,reservation,snapshot,inventory,r4) {
  assert.equal(reservation.sha256,dl30Reservation,'unexpected_dl30_reservation');
  assert.equal(reservation.storedAt,reservedAt,'unexpected_reservation_time');
  assert.deepEqual(reservation.data.slots,slots,'unexpected_reservation_slots');
  assert(!reservation.data.registryRevisions.includes(dl30Revision),'exposure_predates_reservation');
  if (!snapshot.revisions.includes(dl30Revision)) return inventory;
  const bindings = reservedBindings();
  const ids = {mapIds:bindings.flatMap(r=>r.mapIds),openDotaSeriesIds:bindings.map(r=>r.seriesId),
    pandaScoreMeetingIds:slots};
  const {rows} = await db.query(`
    SELECT DISTINCT field, item FROM research_exposure_snapshots s
    CROSS JOIN LATERAL jsonb_each(s.snapshot_text::jsonb->'inventory') AS e(field,items)
    CROSS JOIN LATERAL jsonb_array_elements_text(items) AS data(item)
    WHERE s.sha256<>$1 AND ($2::jsonb->field) ? item`,[dl30Revision,ids]);
  const other = Object.fromEntries(fields.map(field=>[field,rows.filter(r=>r.field===field).map(r=>r.item)]));
  return tagSharedReview(inventory,other,r4);
}

// Narrow the union only in memory and only for the verified groups being processed.
export function reservedInventory(source,reservationSha,registeredAt,groups) {
  if (!Object.hasOwn(source,'dl30H2')) return source;
  const {revision,reservation,clearSlots} = source.dl30H2;
  assert.equal(revision,dl30Revision,'unexpected_dl30_revision');
  assert(reservationSha===dl30Reservation && reservation===dl30Reservation && registeredAt===reservedAt,
    'unexpected_dl30_reservation');
  assert(Array.isArray(clearSlots) && clearSlots.every(slot=>slots.includes(slot)) &&
    new Set(clearSlots).size===clearSlots.length,'invalid_clear_slots');
  const expected = reservedBindings();
  for (const row of expected) {
    assert(source.pandaScoreMeetingIds.includes(row.slot) && source.openDotaSeriesIds.includes(row.seriesId) &&
      row.mapIds.every(id=>source.mapIds.includes(id)),'incomplete_dl30_inventory');
  }
  const omit = Object.fromEntries(fields.map(k=>[k,new Set()]));
  for (const {slot,seriesId,mapIds} of groups) {
    const row = expected.find(r=>r.slot===slot);
    assert(row && row.seriesId===seriesId,'dl30_binding_changed');
    assert.deepEqual(row.mapIds,mapIds,'dl30_binding_changed');
    if (!clearSlots.includes(slot)) continue;
    omit.pandaScoreMeetingIds.add(slot);
    omit.openDotaSeriesIds.add(seriesId);
    for (const id of mapIds) omit.mapIds.add(id);
  }
  return Object.fromEntries(fields.map(k=>[k,source[k].filter(id=>!omit[k].has(id))]));
}
