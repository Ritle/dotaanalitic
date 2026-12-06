import assert from 'node:assert/strict';
import {readSnapshot} from './research-inputs.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {findFirstPairs} from './dl30-first-pair-query.mjs';
import {readFirstPairBundle} from './dl30-receipt-bundle.mjs';
import {decodeHistory,historyRevision,readRegistryBlob} from './dl30-shared-history.mjs';
import {attachHistory,readScheduleInputs} from './prepare-dl30-upcoming-bo3.mjs';

export async function compareCycle(inputs,receipts) {
  const remaining=new Map(inputs.map(input=>[input.meeting.providerMatchId,input]));
  assert.equal(remaining.size,inputs.length,'duplicate discovered meeting');
  let compared=0;
  for await (const {name,bytes} of receipts) {
    const {format,mode,preparedAt,preparedBeforeScheduledStart,input}=JSON.parse(bytes);
    assert.equal(format,'dl30-first-pair-input-v1');
    assert.equal(mode,'automatic');
    const id=input.meeting.providerMatchId;
    const teams=input.meeting.opponents.map(t=>t.providerTeamId).sort((a,b)=>a.length-b.length || a.localeCompare(b));
    assert.equal(name,[id,...teams].join('-')+'.json');
    assert(evidenceMicros(input.page.cutoff)<=evidenceMicros(preparedAt));
    assert(preparedBeforeScheduledStart===true && evidenceMicros(preparedAt)<evidenceMicros(input.meeting.scheduledAt));
    const actual=remaining.get(id);
    assert(actual,'reference pair missing from discovery or duplicated: '+id);
    for (const key of ['page','checkedAt','meeting','sides','candidate','historyFrozenAt','status','reason','reasons','feature','forecastIssued']) {
      assert.deepEqual(actual[key],input[key],id+' differs in '+key);
    }
    remaining.delete(id);
    compared++;
  }
  assert(compared>0 && remaining.size===0,'reference does not cover the discovered pairs');
  return compared;
}

export async function runCycle(page,bundle,registryUrl) {
  assert(page==='latest' || /^[1-9]\d{0,18}$/.test(page),'expected latest or a saved page ID');
  assert(bundle===undefined || /^[a-f0-9]{64}$/.test(bundle),'expected optional bundle SHA-256');
  const operations=new URL(registryUrl);
  assert.equal(operations.pathname,'/dota_registry');
  operations.pathname='/dota_operations_stage';
  const startedAt=new Date().toISOString();
  const cycle=await readSnapshot(operations.href,async db=>{
    const {rows:[head]}=await db.query('SELECT revision::text FROM operations_sync.receipts AS receipt ORDER BY receipt.revision DESC LIMIT 1');
    assert(head,'missing operational revision');
    const found=await findFirstPairs(db,page==='latest'?null:page);
    const inputs=[];
    let history;
    const loadHistory=()=>history??=readRegistryBlob(registryUrl,historyRevision.artifactSha256,historyRevision.compressedBytes).then(decodeHistory);
    for (const pair of found.pairs) {
      const input=await readScheduleInputs(db,pair.pageId,pair.meetingId);
      assert.equal(input.page.id,pair.pageId);
      assert.equal(input.meeting.providerMatchId,pair.meetingId);
      assert.deepEqual(input.meeting.opponents.map(o=>o.providerTeamId).sort(),[pair.team1,pair.team2].sort());
      assert.equal(input.forecastIssued,false);
      assert.notEqual(input.reserveStatus,'registry_read_failed','failed to verify reserve lineup');
      inputs.push(await attachHistory(input,loadHistory));
    }
    return {revision:head.revision,pageId:found.pageId,reason:found.reason,inputs};
  });
  const finishedAt=new Date().toISOString();
  const compared=bundle ? await compareCycle(cycle.inputs,readFirstPairBundle(registryUrl,bundle)) : null;
  return {format:'dl30-bo3-shadow-cycle-v1',mode:page==='latest'?'latest_synced_schedule':'archived_page',
    startedAt,finishedAt,pageId:cycle.pageId,revision:cycle.revision,reason:cycle.reason??null,
    historySha256:historyRevision.artifactSha256,referenceSha256:bundle??null,compared,forecastIssued:false,
    rows:cycle.inputs.map(i=>({meetingId:i.meeting.providerMatchId,firstPage:i.page.id,cutoff:i.page.cutoff,
      scheduledAt:i.meeting.scheduledAt,beforeScheduledStart:evidenceMicros(finishedAt)<evidenceMicros(i.meeting.scheduledAt),
      status:i.status,reasons:i.reasons??(i.reason?[i.reason]:[]),fingerprint:i.feature?.fingerprint??null}))};
}
