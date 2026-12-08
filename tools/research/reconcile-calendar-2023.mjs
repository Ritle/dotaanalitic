import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';

const inputs={
  '.tools/yr23-archived-eight.json':'f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b',
  'docs/evidence/s3-09-bo3-2023-schedule.json':'d53db176be9e077cbbd202aba1837184832d4f6c826699165ae56e0c916fb9df',
  '.tools/s3-09-pc2-historical-panel-503-r1.json':'43a492f14e1a4d70c536db482a37492ee1948a68d1d796d25e18e9e71aaadf76',
  '.tools/panel503-s3-09-liquipedia-tier-list-crosscheck.json':'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  '.tools/pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d'
};
const captures={
  calendar:['docs/evidence/s3-09-tier1-calendar-2023.json','47887ba430c55754e4b3b6aad63da09b197b749cb7d14338c153b31d1e015f8a'],
  catalogue:['.tools/yr23-catalogue.json','1f42f8fc5fbfcdcb24a52d9469445752b608d43e1adc72370d05cb984398b893'],
  '5806':['.tools/yr23-5806.json','82aa9a9b5517b6ffb7e71bd0e51aa7badc1050180564ec4c0b6342f10a5d1380'],
  '6138':['.tools/yr23-6138.json','1fc722d2dfaba9b1081d6c9a94d7a82aab0bf94dc3f64976522a712f46c7fb96']
};
const additional={
  '5806':{leagueId:'15196',stages:[10319,10320,10321,10322],slug:'dreamleague-19-2023'},
  '6138':{leagueId:'15638',stages:[11688,11689,11690],slug:'dota-2-betboom-dacha-2023'}
};

export function calendarDates(dates) {
  const m=/^([A-Z][a-z]{2}) (\d{2})\s*–\s*(?:([A-Z][a-z]{2}) )?(\d{2}), (2023)$/.exec(dates);
  assert(m,'Invalid dates in annual listing');
  return [[m[1],m[2]],[m[3]??m[1],m[4]]].map(([month,day])=>{
    const date=new Date(month+' '+day+', '+m[5]+' 00:00:00 GMT');
    assert.equal(date.getUTCDate(),Number(day));
    return date.toISOString().slice(0,10);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,archive,...rest]=process.argv.slice(2);
  assert(output && !rest.length);
  const [eight,base,panel,crosscheck,ledger]=await Promise.all(Object.entries(inputs).map(([file,digest])=>pinned(file,digest)));
  const evidence=archive?JSON.parse(await readFile(archive)).evidence:{};
  for (const [key,[path,digest]] of Object.entries(captures)) {
    if(!archive) evidence[key]=await pinned(path,digest);
    const bytes=JSON.stringify(evidence[key],null,key==='calendar'?2:undefined)+'\n';
    assert.equal(sha(bytes),digest,'Changed capture '+key);
  }
  const {calendar,catalogue}=evidence;
  assert.equal(calendar.firstTier2.rank,calendar.rows.length+1);
  assert.equal(calendar.firstTier2.tier,2);
  const allIds=new Set(), editions=[];
  assert.equal(catalogue.rows.length,catalogue.total);
  for (const [rank,name,dates,edition] of calendar.rows) {
    const prior=base.editions.find(e=>e.edition===edition);
    const policy=prior??additional[edition];
    const provider=catalogue.rows.find(e=>String(e.id)===edition);
    const stages=prior?prior.stages.map(s=>s.id):policy.stages;
    const leagueId=policy.leagueId;
    if(!prior) assert.equal(provider.slug,policy.slug);
    const batch=prior?eight.editions.find(e=>e.leagueId===leagueId && String(e.catalogue.id)===edition).meetings:evidence[edition];
    assert.equal(batch.rows.length,batch.total);
    const main=batch.rows.filter(m=>stages.includes(m.stage));
    const finished=main.filter(m=>m.status==='finished');
    const zone=edition==='6682'?'America/Los_Angeles':'UTC';
    const date=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});
    const start=finished.map(m=>m.beginAt).sort()[0],end=finished.map(m=>m.endAt).sort().at(-1);
    assert.deepEqual([date.format(new Date(start)),date.format(new Date(end))],calendarDates(dates),name);
    const bo3Ids=finished.filter(r=>r.format===3).map(r=>String(r.id)).sort();
    for (const id of bo3Ids) { assert(!allIds.has(id),'Duplicate meeting'); allIds.add(id); }
    let review;
    if(prior) {
      const historical=panel.editions.find(e=>e.edition===edition && e.leagueId===leagueId);
      assert.deepEqual(historical.rows.map(r=>r.meetingId).sort(),bo3Ids);
      review={previousMaximum:historical.remainingMaximum};
    }else{
      const stageRows=provider.stages.filter(s=>stages.includes(s.id));
      const result=reviewEdition({edition,leagueId,name,meetings:{total:main.length,rows:main},
        stages:{total:stageRows.length,rows:stageRows}},{edition,leagueId,stages},crosscheck.metadata.rows,
        {leagueId,candidateSeriesIds:[]},ledger.inventory);
      assert.deepEqual(result.meetings.map(m=>m.meetingId).sort(),bo3Ids);
      review={meetings:result.meetings.map(m=>({meetingId:m.meetingId,stage:m.stage,candidates:m.candidates,
        status:m.status==='outside_frozen_candidates'?'unique_time_match_without_direct_hit':m.status})),directHits:result.counts.previously_seen??0};
    }
    editions.push({rank,name,dates,edition,leagueId,slug:provider.slug,previouslyInEight:Boolean(prior),
      mainStages:stages,startUtc:start,endUtc:end,comparisonZone:zone,bo3Ids,excludedStages:provider.stages.filter(s=>!stages.includes(s.id)).map(s=>s.id),
      otherStageFinishedBo3:batch.rows.filter(m=>!stages.includes(m.stage) && m.status==='finished' && m.format===3).length,review});
  }
  assert.deepEqual(editions.filter(e=>e.previouslyInEight).map(e=>e.edition).sort(),base.editions.map(e=>e.edition).sort());
  assert.deepEqual(editions.filter(e=>!e.previouslyInEight).map(e=>e.edition).sort(),Object.keys(additional).sort());
  const report={format:'bo3-annual-2023-crosscheck-v1',inputs,captures,evidence,editions,
    previousDenominator:base.summary.denominator,previousMaximum:panel.years['2023'].remainingMaximum,
    expandedDenominator:allIds.size,registryRevisionCount:ledger.revisions.length,registryVerifiedAt:'2026-12-08T06:56:43.974Z',
    dachaDisclosureReview:'required: archived playoff opponents and their order were reviewed; earlier searches exposed placements and individual results',
    independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(editions.length,allIds.size,editions.filter(e=>!e.previouslyInEight).map(e=>[e.name,e.bo3Ids.length,e.review.directHits]));
}
