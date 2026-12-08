import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pinned} from './research-inputs.mjs';

const inputs={
  's3-09-pc2-2024-calendar-r1.json':'529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d',
  's3-09-pc2-snow24-r1.json':'1174b8f49e6803ae9e19836dee1a4fba0872a96433868eec394f85dffddc6387',
  's3-09-pc2-elite24-r1.json':'8a349068a18c197ddbc3f96dfc55479eddc8f15d3202965236c050cf61d7ad66',
  's3-09-pc2-dubai24-r1.json':'d169234bbf7630f363e96cc6e26c489b3eefe357dd5e7c00bda65a99dff0e413',
  's3-09-pc2-wallachia1-r1.json':'d9dce04d16b2827a7b67eded586a956821f4b0d5f8ddcffc7f1bcb0bee233b45',
  's3-09-pc2-ti24-r1.json':'9cf521dc7c9af5d392c6729cb44be7d65999d80516f11c4d48622dd961cc920c',
  's3-09-pc2-dreamleague24-r1.json':'7d389663dd5f287a8572326f0bb2ebaff69f6ea309fea9c2ec1e83ee24d344d3'
};
const [output,...rest]=process.argv.slice(2);
assert(output && !rest.length);
const [calendar,ledger,snow,elite,dubai,wallachia,ti,dl]=await Promise.all(
  Object.entries(inputs).map(([name,digest])=>pinned('.tools/'+name,digest)));
const later=new Map();
function track(edition,meetingId,source,mapIds) {
  assert(!later.has(meetingId));
  later.set(meetingId,{edition,source,mapIds});
}
for(const r of snow.rows.filter(r=>r.format===3)) track(snow.edition,r.meetingId,'snow24',r.directMapHits);
for(const [source,report] of [['elite24',elite],['wallachia1',wallachia],['ti24',ti],['dreamleague24',dl]]) {
  for(const r of report.rows??report.results) track(report.edition,r.meetingId,source,r.ledgerMapHits);
}
track('7130',dubai.meetingId,'dubai24',[dubai.provenMap.id]);
const mapIds=new Set(ledger.inventory.mapIds);
const schedules=new Set(ledger.inventory.pandaScoreMeetingIds);
const series=new Set(ledger.inventory.openDotaSeriesIds);
const rows=calendar.editions.flatMap(e=>e.meetings.map(m=>{
  const details=later.get(m.meetingId);
  const base={edition:e.edition,leagueId:e.leagueId,meetingId:m.meetingId,stage:m.stage};
  if(details){
    later.delete(m.meetingId);
    assert.equal(details.edition,e.edition);
    assert(details.mapIds.every(id=>mapIds.has(id)));
    if(details.mapIds.length) return {...base,status:'exposed',source:details.source,mapHits:details.mapIds};
    assert.equal(m.status,'time_unresolved');
    return {...base,status:'unresolved',source:details.source};
  }
  if(m.status==='technical') return {...base,status:'technical',source:'2024-calendar'};
  assert.equal(m.status,'previously_seen','Missing individual review for '+m.meetingId);
  const seriesHits=m.candidates.filter(id=>series.has(id));
  const meetingHit=schedules.has(m.meetingId);
  assert(meetingHit || (m.candidates.length===1 && seriesHits.length===1));
  return {...base,status:'exposed',source:'2024-calendar',seriesHits,meetingHit};
}));
assert.equal(later.size,0,'Review includes a fixture absent from the calendar');
assert.equal(rows.length,calendar.finishedBo3);
assert.equal(new Set(rows.map(r=>r.meetingId)).size,rows.length);
const hits=rows.flatMap(r=>r.mapHits??[]);
assert.equal(new Set(hits).size,hits.length,'The same exposed map supports two meetings');
const summary=Object.fromEntries(['exposed','technical','unresolved'].map(s=>[s,rows.filter(r=>r.status===s).length]));
const report={format:'bo3-annual-2024-final-v1',inputs,rows,summary,upperBound:summary.unresolved,
  registryRevisionCount:ledger.revisions.length,independentlyAdmitted:0,registrationPerformed:false};
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(rows.length,summary);
