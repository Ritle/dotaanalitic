import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {impact} from './arlington-candidate-disclosure.mjs';
import {possibleWinners} from './reconcile-yerevan-disclosures.mjs';
import {pinned} from './research-inputs.mjs';
import {remainingPanel} from './riyadh-candidate-disclosure.mjs';

const inputs={
  archive:['summer-bracket-6241-r1.json','baa1404d511cc8d24fa21ad14106487565fd9b65d3be9dc8a1a21a22929a3a8a'],
  routes:['summer21-routes.json','5aa5c14673a6d271cea26a3372431aec657e53e91894e7e03b8ef47e568ff786'],
  stage:['summer21-stage.json','c5b25f5aeec01f6fed1326500072108eb673c1264c189179863641dc8361f3cd'],
  ledger:['summer21-ledger.json','6a2d45b452407aec9b14bad05451318c3de9445804dcba661bd360064f7c51cb'],
  binding:['s3-09-summer-2021-bracket-review.json','3f6815b87898d916622ad32fc1d7c93e36b3e414f899021cb1987442b39a49b8'],
  panel:['s3-09-pc2-historical-union-2020-2024-r1.json','c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593'],
  arlington:['s3-09-pc2-arlington22-disclosure-r1.json','a2ac8f64c08481b678fffed64e9c3288899f1642c2dbbe8d54dc2ef4d98a9d47'],
  dubai:['s3-09-pc2-dubai22-disclosure-r1.json','2378970ebe19bd89d3e422079dc471cdff561ab8a39a2dd68056fc1db763540d'],
  riyadh:['s3-09-pc2-riyadh22-disclosure-r1.json','ae291a523e027e5d5afe9b9721a586aaf61f657e2a12908051148a68da6b8637'],
};

export function assessMeeting(fixture,successors) {
  assert.equal(new Set(successors.map(e=>e.route)).size,successors.length,'Repeated route');
  assert.equal(new Set(successors.map(e=>e.child.meetingId)).size,successors.length,'Repeated successor');
  const possibleWinningSides=possibleWinners(fixture,successors);
  const routes=successors.map(({route,child})=>({route,child:child.meetingId,possibleWinningSides:possibleWinners(fixture,[{route,child}])}));
  return {routes,possibleWinningSides};
}

const fixture=row=>({meetingId:row.meetingId,beginAt:row.begin,endAt:row.end,opponents:row.opponents.map(id=>({id:Number(id)}))});

async function main([archiveFile,dir,output,...extra]){
  assert(output && !extra.length,'Expected archived stage projection, receipt directory and new report path');
  const data={};
  for(const [key,[name,digest]] of Object.entries(inputs)){
    const path=key==='archive'?archiveFile:join(key==='binding'?'docs/evidence':dir,name);
    data[key]=await pinned(path,digest);
  }
  const {archive,routes,stage,ledger,binding}=data;
  for(const source of [routes.source,stage.source]){
    assert.equal(source.endpoint,archive.source.endpoint);
    assert.equal(source.provider,'pandascore');
  }
  const byId=new Map(archive.rows.map(row=>[row.meetingId,row]));
  assert.equal(byId.size,archive.rows.length);
  for(const ids of [routes.routes.map(r=>r.id),stage.rows.map(r=>r.meetingId),archive.edges.map(r=>r.id)]){
    assert.deepEqual(ids.sort(),[...byId.keys()].sort());
  }
  const successors=new Map([...byId.keys()].map(id=>[id,[]]));
  for(const row of stage.rows){
    const archived=byId.get(row.meetingId), first=routes.routes.find(r=>r.id===row.meetingId);
    assert.equal(String(row.stage),'6241');
    assert.equal(first.stage,String(row.stage));
    for(const k of ['stage','format','status','begin','end'])assert.equal(row[k],archived[k]);
    assert.deepEqual(row.opponents.toSorted(),archived.opponents.toSorted());
    const ordered=arr=>arr.toSorted((a,b)=>a.id.localeCompare(b.id));
    assert.deepEqual(ordered(row.previous),ordered(first.previous));
    assert.deepEqual(row.previous.map(p=>p.id).sort(),archive.edges.find(e=>e.id===row.meetingId).previous.toSorted());
    for(const p of row.previous){
      const route=({winner:'win',loser:'loss'})[p.type];
      assert(route && successors.has(p.id) && p.id!==row.meetingId);
      successors.get(p.id).push({route,child:fixture(archived)});
    }
  }
  const remaining=remainingPanel(data.panel.rows,[data.arlington,data.dubai,data.riyadh]);
  const editionRows=remaining.filter(r=>r.leagueId==='13228');
  const ids=binding.records.map(r=>r.meetingId).sort();
  assert.deepEqual(ids,editionRows.filter(r=>r.possible).map(r=>r.meetingId).sort());
  assert.deepEqual(ids,archive.rows.filter(r=>r.format===3 && r.status==='finished').map(r=>r.meetingId).sort());
  const inventory={pandaScoreMeetingIds:ids,openDotaSeriesIds:binding.records.map(r=>r.seriesId),mapIds:binding.records.flatMap(r=>r.mapIds)};
  for(const [key,values] of Object.entries(inventory)){
    assert.equal(values.length,new Set(values).size);
    assert.deepEqual(values.toSorted(),ledger.ids[key].toSorted());
    assert(ledger.hits[key].every(id=>values.includes(id)));
  }
  const rows=binding.records.map(({meetingId,seriesId,mapIds})=>{
    const directHit=ledger.hits.pandaScoreMeetingIds.includes(meetingId)||ledger.hits.openDotaSeriesIds.includes(seriesId)||mapIds.some(id=>ledger.hits.mapIds.includes(id));
    return {meetingId,seriesId,mapIds,directHit,...assessMeeting(fixture(byId.get(meetingId)),successors.get(meetingId))};
  });
  const excluded=rows.filter(r=>r.directHit || r.possibleWinningSides===1).map(r=>r.meetingId);
  const report={format:'bo3-summer-2021-disclosure-v1',inputs,leagueId:'13228',edition:'3697',stage:'6241',
    sources:[archive.source,routes.source,stage.source],registryObservedAt:ledger.observedAt,registryRevisionCount:ledger.revisions.length,
    rows,coverage:{edition:impact(editionRows,excluded),year:impact(remaining.filter(r=>r.year===2021),excluded),total:impact(remaining,excluded)},
    independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main(process.argv.slice(2));
