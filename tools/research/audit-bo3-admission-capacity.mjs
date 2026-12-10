import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const DIR='.tools/epl-monitor-preparation/';
const calendarSha='798648db28612640d5b807bd6f3295e60a22c9fcb4e08b99e8379f9d36c37cc4';
const inputs={
  policy:['tools/research/series-validation-policy.json','2c3e6dbabac4301329c022af637050d3dff1ada81a662ce41dc4272d1a57edaa'],
  panel:[DIR+'bo3-whole-edition-capacity-final.json','901c8edae10b77ae1914f3295c8e2dd5287501909e28d8ebc5b6244a357fe166'],
  coverage:[DIR+'bo3-2023-pc2-coverage-after-ten.json','de66306165c249f6effe057ca75cd1202d501f4badaffd71242dd3568a33a6de'],
  replay:[DIR+'bo3-2023-dl20-dpc-elo-replay.json','f1ed6d5eb55ad39a9054b9217cc78efaf0280e034673ca7cbca645a261e2536e'],
  receipts:[DIR+'bo3-2023-dpc-background-receipt-availability.json','826bf4a68cf876bac6bfed4c3fd918412fad350b1386da478001e3d392a3ce53'],
  kualaOpening:[DIR+'kuala-20261210-opening-evidence-final.json','847093a146fe3cc5953d6cdfa403cfea394dacd785d20da67d321f44861bde40'],
  kualaBackground:[DIR+'kuala-20261210-isolated-background-elo.json','4a9277ab9b3882657346e6e2a0c786f69dfd965ac2aa5508d7e8f02dc58a3f21'],
  blast:[DIR+'slam-v-20261210-opening-evidence.json','bcda5c9ede6f0a159a0a26ef7cc078298acce5182bcacfdb76e4ee7dd303eae5'],
  calendar:[DIR+'bo3-grouped-calendar-screen-'+calendarSha+'.json',calendarSha]
};
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
const sorted=x=>[...x].sort();
const add=(rows,key)=>rows.reduce((n,r)=>n+r[key],0);

export function partitionCounts({played,upper,linked,technical},admitted){
  assert([played,upper,linked,technical,admitted].every(n=>Number.isSafeInteger(n)&&n>=0)&&
    admitted<=linked&&linked<=upper&&upper<=played-technical,'non-nested eligibility counts');
  return {played,admitted,linkedNotAdmitted:linked-admitted,missingMembershipLink:upper-linked,
    outsideCandidateUpperBound:played-upper,technicalOutsideUpperBound:technical};
}

export function reconcileFocus(rows,dpcPlans,replay,kuala){
  const index=new Map(rows.map(r=>[r.meetingId,r]));
  assert.equal(index.size,rows.length,'duplicate focused meeting');
  assert(rows.every(r=>r.archivalPossibility&&r.noRecordedOverlap&&r.after.lineups),'unmatched candidate metadata');
  const replayId=replay.target.meetingId, end=index.get(replayId);
  assert(end&&end.cutoff===replay.target.cutoff&&replay.audit.prefixReferenceMatched&&
    replay.audit.permutedInputMatched&&replay.audit.minimumPlayerMaps>=5,'replay is not linked to the focus');
  const approvedDpc=rows.filter(r=>r.after.strict).map(r=>r.meetingId);
  assert.deepEqual(sorted(dpcPlans.map(r=>r.meetingId)),sorted(approvedDpc),'DPC counts differ from receipt shortlist');
  assert(approvedDpc.includes(replayId),'replay not in DPC shortlist');
  assert(kuala.every(k=>index.has(k.meetingId)&&index.get(k.meetingId).cutoff===k.cutoff),'Kuala cutoff/identity not in focus');
  const dpcPending=approvedDpc.filter(mid=>mid!==replayId),isolated=kuala.map(r=>r.meetingId);
  const highlighted=new Set([replayId,...dpcPending,...isolated]);
  assert.equal(highlighted.size,1+dpcPending.length+isolated.length,'overlapping progress categories');
  return {candidates:rows.length,reconstructedOpeningLineups:rows.length,
    verifiedConditionalDpcReplay:[replayId],dpcMetadataWithoutFullReplay:sorted(dpcPending),
    isolatedKualaHistoryGapRepaired:sorted(isolated),otherNotCleared:sorted([...index.keys()].filter(mid=>!highlighted.has(mid)))};
}

export function decideHistoryPath(best,gate){
  assert(Number.isSafeInteger(best.linked)&&Number.isSafeInteger(best.played)&&best.linked<=best.played&&
    Array.isArray(best.leagueIds)&&new Set(best.leagueIds).size===best.leagueIds.length);
  const required=Math.max(gate.minimumSeriesPerFormat,Math.ceil(best.played*gate.minimumCoverage));
  assert.equal(required,best.required,'whole-edition gate changed');
  const linkShortfall=Math.max(0,required-best.linked);
  return {required,linkShortfall,meetsMetadataGate:linkShortfall===0&&best.leagueIds.length>=gate.minimumEventsPerFormat,
    metadataAloneGrantsAdmission:false};
}

async function build(){
  const d=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([key,[path,digest]])=>{
    const b=await readFile(path);
    assert.equal(sha(b),digest,'input bytes changed: '+path);
    return [key,JSON.parse(b)];
  })));
  const {panel,coverage,replay,receipts,kualaOpening,kualaBackground:kuala,blast,calendar,policy}=d;
  for(const s of [panel,coverage,replay,receipts,kualaOpening,kuala,blast]){
    assert(s.targetOutcomesRead===false&&s.independentlyAdmitted===0,'not an unregistered metadata/evidence audit');
  }
  const totals=panel.totals, gate=policy.evaluation;
  assert.equal(policy.status,'prepared_not_registered');
  assert(panel.completeGlobalInventory===false&&!panel.registrationPerformed&&!panel.scoringPerformed);
  assert(totals.editions===panel.editions.length&&['played','upper','linked','technical'].every(k=>totals[k]===add(panel.editions,k)));
  assert(panel.thresholds.series===gate.minimumSeriesPerFormat&&panel.thresholds.editions===gate.minimumEventsPerFormat&&
    panel.thresholds.coverage==='4/5'&&gate.minimumCoverage===0.8);
  const best=panel.wholeEditionBounds.bestLinkedAtCoverage;
  const selected=panel.editions.filter(e=>best.leagueIds.includes(e.leagueId));
  assert(selected.length===best.leagueIds.length&&['played','upper','linked'].every(k=>best[k]===add(selected,k)));
  const near=decideHistoryPath(best,gate);
  assert(!near.meetsMetadataGate&&best.leagueIds.every(x=>x!=='15439'&&x!=='15739'),'focus recommendation needs re-evaluation');
  assert(replay.inputs.coverage===inputs.coverage[1]&&receipts.inputs.coverage===inputs.coverage[1]);
  assert(kuala.status==='isolated_research_input_not_registered'&&kuala.workingDatabaseWrites===0&&
    kuala.summary.canonicalAccountMaps>=kuala.summary.minimum&&kualaOpening.rows.every(r=>!r.releaseHistoryVerified&&!r.verifiedPreStartLineup));
  assert.deepEqual(kuala.targetCutoffs,kualaOpening.rows.map(({meetingId,cutoff})=>({meetingId,cutoff})));
  const focus=reconcileFocus(coverage.rows.filter(r=>r.noRecordedOverlap),receipts.targets,replay,kuala.targetCutoffs);
  assert.equal(focus.candidates,coverage.overviews.currentCandidateSubset.rows);
  assert(blast.candidateSeries===blast.rows.length&&blast.verifiedOpeningLineups===0);
  const stages=calendar.counts, january=calendar.januaryEditionCounts;
  assert(calendar.registeredAt===null&&calendar.exclusionScope.globalComplete===false&&stages.eligible===0&&
    calendar.unapprovedStage.confirmed===false&&january.januaryMainCandidates===0);
  return {format:'bo3-admission-capacity-audit-v1',scope:'saved_reviewed_inputs_only',
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,digest]])=>[k,digest])),
    gate:{minimum:gate.minimumSeriesPerFormat,editions:gate.minimumEventsPerFormat,coverage:gate.minimumCoverage},
    historical:{cutoff:panel.cutoff,registryObservedAt:panel.registryObservedAt,editions:totals.editions,
      ...partitionCounts(totals,panel.independentlyAdmitted),knownNewOverlapsInBroadHistoricalPanel:panel.merge.broadHistoricalRemoved,
      bestWithLinkedIds:best,bestTheoretical:panel.wholeEditionBounds.bestUpperAtCoverage,decision:near},
    focus2023:{...focus,verifiedHistoricalPreStartLineups:coverage.historicalPreStartLineupsVerified},
    blast:{candidates:blast.candidateSeries,verifiedOpeningLineups:blast.verifiedOpeningLineups},
    prospective:{checkedAt:calendar.checkedAt,until:calendar.until,scheduledBO3:stages.bo3,reservedInR2:stages.reservedBO3,
      remainingUnapproved:stages.bo3-stages.reservedBO3,eligible:stages.eligible,januaryMainCandidates:january.januaryMainCandidates},
    deferDreamLeague21ReceiptFetch:true,independentlyAdmitted:0,registrationPerformed:false,
    targetOutcomesRead:false,scoringPerformed:false,workingDatabaseWrites:0};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'output file required');
  const report=await build(),body=json(report);
  await writeFile(out,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),historical:report.historical,focus2023:report.focus2023,prospective:report.prospective}));
}
