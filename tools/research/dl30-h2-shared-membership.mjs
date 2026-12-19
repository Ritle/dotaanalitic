import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,writeFile,link,unlink,rmdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {id,sha} from './exposure-ledger-core.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {reservedInventory} from './dl30-playoff-exposure.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import calendar from '../../docs/evidence/dl30-playoff-bo3-upcoming-20261208.json' with {type:'json'};
import h2Policy from './player-hero-conditional-future-policy.json' with {type:'json'};
import {study} from './reconcile-dl30-playoff-bo3.mjs';

export const reservationName = 'pc2-dl30-h2-shared-reservation-v1.json';
const format = 'h2-shared-series-reservation-v1';
const slots = calendar.rows.filter(row=>policy.slots.includes(row.id));
const initialById = new Map(slots.map(row=>[row.id,row.scheduledAt]));
const encode = value=>Buffer.from(JSON.stringify(value));
const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const exclusionSets = (...inventories)=>Object.fromEntries(fields.map(key=>[key,new Set(inventories.flatMap(i=>i[key]))]));
const candidate = h2Policy.candidate.artifactSha256;

async function lookup(db,name) {
  const prefix=Buffer.from('{"format":"shared-research-report-v1","name":'+JSON.stringify(name)+',');
  const {rows}=await db.query('SELECT sha256,body,stored_at FROM research_artifacts WHERE octet_length(body)<4096 AND substring(body from 1 for $1)=$2',[prefix.length,prefix]);
  assert(rows.length<=1,'duplicate_named_registry_entry');
  if (!rows.length) return null;
  const [pointer]=rows;
  assert.equal(sha(pointer.body),pointer.sha256,'registry_pointer_hash_changed');
  const {sha256}=JSON.parse(pointer.body);
  const {rows:[artifact]}=await db.query('SELECT body FROM research_artifacts WHERE sha256=$1',[sha256]);
  assert(artifact && sha(artifact.body)===sha256,'registry_body_hash_changed');
  return {sha256,storedAt:pointer.stored_at.toISOString(),data:JSON.parse(artifact.body)};
}

export function verifySharedReservation(receipt) {
  const {data,storedAt}=receipt;
  assert(data.format===format && data.sourceStudy===study && data.candidateSha256===candidate &&
    data.editionId===policy.edition && data.stageId===policy.stage && data.supplementalOnly===true,'unexpected_shared_h2_reservation');
  assert(sha(encode(data))===receipt.sha256 && Number.isFinite(Date.parse(storedAt)),'reservation_receipt_invalid');
  assert(data.slots.length && new Set(data.slots).size===data.slots.length &&
    data.slots.every(slot=>initialById.has(slot) && Date.parse(storedAt)<Date.parse(initialById.get(slot))),
    'reservation_after_cutoff_or_unknown_slot');
  return receipt;
}

export async function readSharedH2Reservation(db) {
  const receipt=await lookup(db,reservationName);
  return receipt ? verifySharedReservation(receipt) : null;
}

export function planSharedReservation(now,inventory,baseline,reviewedMetadata) {
  const excluded=exclusionSets(inventory,baseline);
  const eligible=slots.filter(row=>Date.parse(row.scheduledAt)>now && !excluded.pandaScoreMeetingIds.has(row.id));
  assert(eligible.length,'no_upcoming_unexposed_slots');
  return {...reviewedMetadata,format,sourceStudy:study,candidateSha256:candidate,editionId:policy.edition,stageId:policy.stage,
    supplementalOnly:true,slots:eligible.map(row=>row.id)};
}

export function buildSharedH2Membership(receipt,results,inventory) {
  verifySharedReservation(receipt);
  const reserved=new Set(receipt.data.slots), seen=new Set(), series=new Set(), maps=new Set();
  const groups=results.filter(row=>reserved.has(row.slot) && row.h2Membership).map(({slot,h2Membership})=>({
    slot,seriesId:h2Membership.seriesId,mapIds:h2Membership.maps.map(map=>map.matchId)
  }));
  const exclusions=exclusionSets(reservedInventory(inventory,receipt.sha256,receipt.storedAt,groups));
  const rows=[];
  for (const result of results) {
    if (!reserved.has(result.slot)) continue;
    assert(!seen.has(result.slot),'duplicate_slot_review');
    seen.add(result.slot);
    const proof=result.h2Membership;
    if (!proof) {rows.push({slot:result.slot,status:'awaiting_verified_maps'});continue;}
    id(proof.seriesId);
    assert(!series.has(proof.seriesId) && [2,3].includes(proof.maps.length),'ambiguous_native_series');
    series.add(proof.seriesId);
    for (const map of proof.maps) {
      id(map.matchId);id(map.receiptId);
      assert(!maps.has(map.matchId),'map_claimed_by_two_slots');
      maps.add(map.matchId);
    }
    const mapIds=proof.maps.map(map=>map.matchId);
    const {status}=screenExposure({seriesId:proof.seriesId,meetingId:result.slot,mapIds},exclusions);
    const beforeFirst=Date.parse(receipt.storedAt)<Date.parse(proof.firstMapAt);
    rows.push({slot:result.slot,seriesId:proof.seriesId,maps:proof.maps.map(({matchId,receiptId})=>({matchId,receiptId})),
      status:!beforeFirst?'reservation_after_actual_start':status==='excluded_whole_series'?status:'enrolled_for_h2'});
  }
  for(const slot of reserved) if(!seen.has(slot)) rows.push({slot,status:'awaiting_verified_maps'});
  rows.sort((a,b)=>a.slot.localeCompare(b.slot));
  const included=rows.filter(row=>row.status==='enrolled_for_h2');
  return {format:'h2-shared-series-map-membership-v1',supplementalOnly:true,reservationSha256:receipt.sha256,
    registeredAt:receipt.storedAt,rows,series:included.length,mapIds:included.flatMap(row=>row.maps.map(map=>map.matchId)),
    scoringAllowed:false,activationAllowed:false};
}

export async function saveSharedH2Membership(directory,report) {
  const bytes=encode(report),digest=sha(bytes);
  await mkdir(directory,{recursive:true});
  const output=join(directory,digest+'.json');
  const temp=await mkdtemp(join(directory,'.stage-')),staged=join(temp,'report');
  try {
    await writeFile(staged,bytes,{flag:'wx',flush:true});
    try {await link(staged,output);}
    catch(error) {
      if(error.code!=='EEXIST') throw error;
      assert.equal(sha(await readFile(output)),digest,'membership_receipt_changed');
    }
  } finally {
    await unlink(staged).catch(error=>{if(error.code!=='ENOENT')throw error;});
    await rmdir(temp);
  }
  return {output,sha256:digest,series:report.series,maps:report.mapIds.length};
}

async function reserve() {
  const connectionString=process.env.RESEARCH_DATABASE_URL;
  const db=new pg.Client({connectionString,connectionTimeoutMillis:5000,statement_timeout:20000});
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[reservationName]);
    const existing=await readSharedH2Reservation(db);
    if(existing){await db.query('COMMIT');return existing;}
    const original=await lookup(db,'pc2-dl30-playoff-bo3-registration.json');
    assert(original?.sha256===study,'bo3_source_registration_missing');
    const baselineBytes=await readFile('../pc2-s3-09-tier1-calendar/.tools/pc2-dl31-union-20261211-r4.json');
    const baseline=JSON.parse(baselineBytes),baselineSha256=sha(baselineBytes);
    assert.equal(baselineSha256,'c176b2387e204ed47bcdb68d87493e1ed6676b54f70373083cc3c14f8005cae2');
    const current=await sharedExposure(connectionString);
    assert(current.revisions.length,'shared_exposure_inventory_empty');
    const {rows:[clock]}=await db.query('SELECT clock_timestamp() AS now');
    const data=planSharedReservation(clock.now.getTime(),current.inventory,baseline,{baselineSha256,
      exposureSha256:sha(encode(current.inventory)),exposureObservedAt:current.observedAt,registryRevisions:current.revisions});
    const bytes=encode(data),digest=sha(bytes);
    const entry=encode({format:'shared-research-report-v1',name:reservationName,reportFormat:format,sha256:digest});
    for(const body of [bytes,entry])await db.query('INSERT INTO research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[sha(body),body]);
    const receipt=await readSharedH2Reservation(db);
    assert(receipt?.sha256===digest,'shared_reservation_not_written');
    // Compare the revision set before publishing the reservation.
    const {rows:[snap]}=await db.query('SELECT array_agg(sha256 ORDER BY sha256 COLLATE "C") AS revisions FROM research_exposure_snapshots');
    assert.deepEqual(snap.revisions,current.revisions,'exposure_changed_before_registration');
    await db.query('COMMIT');
    return receipt;
  } catch(error) {await db.query('ROLLBACK');throw error;}
  finally {await db.end();}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  assert.deepEqual(process.argv.slice(2),['reserve'],'usage: dl30-h2-shared-membership.mjs reserve');
  const receipt=await reserve();
  console.log(JSON.stringify({name:reservationName,sha256:receipt.sha256,storedAt:receipt.storedAt,slots:receipt.data.slots}));
}
