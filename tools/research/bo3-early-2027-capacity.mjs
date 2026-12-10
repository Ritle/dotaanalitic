import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const evidencePath='docs/evidence/s3-09-bo3-early-2027-format-sources.json';
const policyPath='tools/research/series-validation-policy.json';
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
const int=n=>Number.isSafeInteger(n)&&n>=0;
const sum=xs=>xs.reduce((a,b)=>a+b,0);
const expectedLabels=new Set(['UB Quarter Final 1','UB Quarter Final 2','UB Semi Final 1','UB Semi Final 2',
  'LB Quarter Final 1','LB Quarter Final 2','UB Final','LB Semi Final','LB Final','Grand Final',
  'Seeding Match 1','Seeding Match 2','Match 1','Match 2']);

// Project slot labels only. Page placeholder clock values are not fixture deadlines.
export function projectBlastSlots(html){
  const counts={groupA:0,groupB:0,groupC:0,groupD:0,seeding:0,lastChance:0,playoffsBeforeGrandFinal:0,grandFinal:0};
  const seen=new Set();
  for(const [,raw] of html.matchAll(/<span class="text-neutral font-style-body-b3">([\s\S]*?)<\/span>/g)){
    const text=raw.replace(/<[^>]*>/g,'').trim();
    const group=/^Group ([A-D])\s*\u00b7/.exec(text);
    if(group){counts['group'+group[1]]++;continue;}
    assert(expectedLabels.has(text)&&!seen.has(text),'unexpected or duplicate official bracket slot');
    seen.add(text);
    if(text.startsWith('Seeding'))counts.seeding++;
    else if(text.startsWith('Match'))counts.lastChance++;
    else if(text==='Grand Final')counts.grandFinal++;
    else counts.playoffsBeforeGrandFinal++;
  }
  assert(seen.size===expectedLabels.size&&['A','B','C','D'].every(g=>counts['group'+g]===5),'incomplete official bracket');
  return counts;
}

export function playoffBo3BeforeBo5Final(upper,lower){
  assert(int(upper)&&int(lower)&&upper>1,'invalid bracket entrants');
  // Double elimination with no bracket reset. Lower-bracket starters have already
  // spent one life. The sole grand-final slot is excluded.
  return 2*(upper+lower-1)-lower-1;
}

export function windowCapacity(plannedBo3,events,gate){
  assert(int(plannedBo3)&&int(events)&&Number.isSafeInteger(gate.minimumSeriesPerFormat)&&
    gate.minimumSeriesPerFormat>0&&Number.isSafeInteger(gate.minimumEventsPerFormat)&&
    gate.minimumCoverage>0&&gate.minimumCoverage<=1,'invalid capacity input');
  const targetAtCoverageFloor=Math.ceil(gate.minimumSeriesPerFormat/gate.minimumCoverage);
  const minimumRequired=Math.max(gate.minimumSeriesPerFormat,Math.ceil(plannedBo3*gate.minimumCoverage));
  const possible=plannedBo3>=minimumRequired&&events>=gate.minimumEventsPerFormat;
  return {plannedBo3,events,minimumRequired,possibleOnVolume:possible,
    requiredCoveragePct:possible?Math.round(minimumRequired/plannedBo3*10000)/100:null,
    maxMissing:possible?plannedBo3-minimumRequired:null,
    addForRawCount:Math.max(0,gate.minimumSeriesPerFormat-plannedBo3),
    addToPlanAtCoverageFloor:Math.max(0,targetAtCoverageFloor-plannedBo3)};
}

export function capacity(source,policy){
  assert(source.format==='bo3-early-2027-format-evidence-v1'&&source.outcomesRead===false&&
    source.eventAndFixtureIdsReconciledWithR2===false);
  assert(policy.format==='series-validation-policy-v1'&&policy.status==='prepared_not_registered');
  const e=policy.evaluation, {dreamLeague31:dl,blastSlamX:blast,pglMarchReserve:pgl,fissure}=source;
  const s=dl.scenario, slots=blast.publishedSlotCounts;
  const slotKeys=Object.keys(slots),covered=new Set([...blast.officialBo3Stages,...blast.secondaryBo3Stages,'grandFinal']);
  assert(slotKeys.every(k=>int(slots[k])&&covered.has(k))&&covered.size===slotKeys.length&&
    covered.size===blast.officialBo3Stages.length+blast.secondaryBo3Stages.length+1&&
    blast.officialGrandFinalBestOf===5&&slots.grandFinal===1,'BLAST slot evidence double-counts or omits stages');
  assert(s.groups*s.teamsPerGroup===dl.officialTeams&&s.playoffStartsUpper+s.playoffStartsLower<=dl.officialTeams&&
    s.groupsBestOf===3&&s.playoffGrandFinalBestOf===5,'DL31 scenario does not match published field');
  assert(fissure.publicBo3Counts.length===fissure.windows.length&&fissure.publicBo3Counts.every(n=>n===null)&&
    fissure.tier1StageBindingVerified===false&&pgl.confirmedBo3Count===null,'new evidence requires explicit review');
  const blastExplicit=sum(blast.officialBo3Stages.map(x=>slots[x]));
  const blastSecondary=sum(blast.secondaryBo3Stages.map(x=>slots[x]));
  const blastEstimated=blastExplicit+blastSecondary;
  const groups=s.groups*s.teamsPerGroup*(s.teamsPerGroup-1)/2;
  const playoffs=playoffBo3BeforeBo5Final(s.playoffStartsUpper,s.playoffStartsLower);
  const dlEstimated=groups+playoffs;
  const pglEstimated=sum(pgl.scenarioSwissRounds)+playoffBo3BeforeBo5Final(pgl.scenarioPlayoffStartsUpper,0);
  const window=(n,events)=>windowCapacity(n,events,e);
  return {format:'bo3-early-2027-capacity-report-v1',reviewedOnMoscowDate:source.reviewedOnMoscowDate,
    gate:{qualifiedSeries:e.minimumSeriesPerFormat,editions:e.minimumEventsPerFormat,coverage:e.minimumCoverage,
      plannedAtCoverageFloor:Math.ceil(e.minimumSeriesPerFormat/e.minimumCoverage)},
    countByEvent:{
      dreamLeague31:{organizerVerifiedBo3Count:null,scenarioGroupBo3:groups,scenarioPlayoffBo3:playoffs,scenarioTotal:dlEstimated},
      blastSlamX:{officialPublishedBracketSlots:sum(Object.values(slots)),organizerDescribedBo3Slots:blastExplicit,
        secondaryExtraBo3Slots:blastSecondary,scenarioTotal:blastEstimated,separateLockoutStratum:blast.lockout},
      fissure:{officialFormatCount:null,windows:fissure.windows},
      pglMarchReserve:{organizerVerifiedBo3Count:null,scenarioIfPreviousFormatRepeats:pglEstimated}
    },
    windows:{
      januaryWithFissureRequired:window(dlEstimated,1),
      februaryUsingExplicitBlast:window(dlEstimated+blastExplicit,2),
      februaryUsingSecondaryBlast:window(dlEstimated+blastEstimated,2),
      withMarchReserveUsingExplicitBlast:window(dlEstimated+blastExplicit+pglEstimated,3),
      withMarchReserveUsingSecondaryBlast:window(dlEstimated+blastEstimated+pglEstimated,3),
      withoutBlastUsingMarchReserve:window(dlEstimated+pglEstimated,2),
      marchStressIfDl31GroupsAreNotBo3:window(playoffs+blastEstimated+pglEstimated,3)
    },
    fullyReconciledNewFixtureIds:0,registrationPerformed:false,scoringPerformed:false,
    outcomesRead:false,activationAllowed:false,predictiveGateChanged:false};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,blastHtml,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'output file required; optional saved official BLAST HTML');
  const evidence=await readFile(evidencePath),policy=await readFile(policyPath);
  const source=JSON.parse(evidence);
  if(blastHtml){
    const html=await readFile(blastHtml);
    assert.equal(sha(html),source.blastSlamX.officialBracketBodySha256,'organizer snapshot changed');
    assert.deepEqual(projectBlastSlots(html.toString('utf8')),source.blastSlamX.publishedSlotCounts,'organizer slot projection mismatch');
  }
  const report={...capacity(source,JSON.parse(policy)),inputs:{[evidencePath]:sha(evidence),[policyPath]:sha(policy)}};
  const body=json(report);
  await writeFile(out,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),events:report.countByEvent,windows:report.windows,fullyReconciledNewFixtureIds:0}));
}
