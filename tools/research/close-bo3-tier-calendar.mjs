import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';

const priorSha='0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const calendarSha='4c046e7ba8f5f3a19a6c6f7e8e45fe420f16c7db34dbf2435573f4febad1da9e';
const catalogueSha='2be4ced70b85115dfedde62721512cf3b969f129f6edc2d55076e2683bada266';
const reportPins={
  'blast-2025-schedules':'75f3bf979e48a7ecbdb110b51d01fafa2a43173c7a75c0d52ca7d9da27b3ccf3',
  'fissure-playground-1':'eaec3b41b153196ea15d8edae8f27fa7f222e0d64ab8f2ae73b027806dd362b2',
  'fissure-universe4':'e614d1c4846787b784cecd7003e585854989d308d8c2c75053b8fd55eab91c3f',
  'esl-raleigh-2025':'3a785a2521dbb32782cfa7f6b1529e5cb2da185cc859c3eaa295866288e09b94',
  'dreamleague-26':'d3ecfbbe53ebf1621cd6ad6609cbfbe64fccea3ef0870d833f6fd7ef407467f5',
  'ewc-2025':'0df6e4a7bef5857735661ec2de05cc4046e023c3bdb13b27c27623a7c732cd7e',
  'clavision-2025':'806d3b4927a529f3c65cf20d387fa2761196eb2ea55ccb57397bd80fb65a49b0',
  universe6:'e21471bb1c19dac38bd21caa39ec14225b514798f3b3bbc0b981cf1a3cbb2cf9',
  ti25:'544a2918fc2096cf3fd0860b974615198912236698739b263701964c63982fef',
  blast4:'322bcaaaa2d314b0b8261cfaedc5718bd8019a47992286aaad2e79eea38a9c02',
  wall6:'f23eb26616fece5ad95e008a3efce8ad6102099df7a2a9a828e094dcf13ac2ca'
};
// Reviewed main edition IDs. The other same-league records include qualifiers.
const ids2026=new Map([
  ['BLAST SLAM VI',10154],['DreamLeague Season 28',10217],['PGL Wallachia Season 7',10289],
  ['ESL One Birmingham 2026',10357],['PGL Wallachia Season 8',10457],['DreamLeague Season 29',10590],
  ['BLAST SLAM VII',10551],['Esports World Cup 2026',10728],['1win Essence II',10832],
  ['The International 2026',10828],['BLAST SLAM VIII',11012],['PARI Universe',11124],
  ['1win Essence III',11185],['BLAST SLAM IX',11187]
]);
const reviewedOther=[
  {id:10121,tier:2,source:'https://liquipedia.net/dota2/FISSURE/Universe/8'},
  {id:10335,tier:2,source:'https://liquipedia.net/dota2/NarodCast/PREMIER_SERIES/1'},
  {id:10989,tier:2,source:'https://liquipedia.net/dota2/Portal:Statistics/2026'},
  {id:10576,tier:2,source:'https://liquipedia.net/dota2/1win_Team/Results'},
  {id:10784,tier:2,source:'https://liquipedia.net/dota2/Games_of_the_Future/2026'}
];

export function reconcileSections(rows,editions) {
  const key=([name,start,end]) => JSON.stringify([name,start,end]);
  assert.equal(new Set(rows.map(r => r[0])).size,rows.length,'Duplicate calendar edition');
  assert.deepEqual(rows.map(key).sort(),editions.map(e=>key([e.name,e.start,e.end])).sort(),
    'Calendar edition or dates differ from the prior screen');
}

export function checkCatalogue(catalogue) {
  const starts=Date.parse(catalogue.start),cutoff=Date.parse(catalogue.cutoff);
  const seen=new Set();
  assert.equal(catalogue.parts.length,2);
  for (const [partIndex,part] of catalogue.parts.entries()) {
    assert.equal(part.total,part.rows.length);
    assert.equal(part.pages.reduce((n,p)=>n+p.count,0),part.total,'Incomplete catalogue pagination');
    for (const row of part.rows) {
      assert(!seen.has(row.id),'Duplicate provider edition');
      seen.add(row.id);
      const begin=Date.parse(row.begin),end=Date.parse(row.end);
      assert(partIndex===0 ? begin>=starts && begin<=cutoff : begin<starts && end>=starts && end<=cutoff);
    }
  }
  return catalogue.parts.flatMap(p=>p.rows);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,archive,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'Expected new output path and optional archived report');
  const prior=await pinned('.tools/s3-09-pc2-tier-calendar-20261207-r2.json',priorSha);
  const calendar=JSON.parse(await readFile('docs/evidence/s3-09-tier1-calendar-year-sections.json'));
  assert.equal(sha(JSON.stringify(calendar)),calendarSha);
  reconcileSections(calendar.rows,prior.editions);
  const catalogue=archive ? JSON.parse(await readFile(archive)).catalogue :
    await pinned('.tools/bo3-2026-editions-catalogue.json',catalogueSha);
  assert.equal(sha(JSON.stringify(catalogue)+'\n'),catalogueSha);
  assert.equal(Date.parse(catalogue.cutoff),Date.parse(prior.cutoff));
  const provider=checkCatalogue(catalogue);
  const covered=new Map();
  const maps=new Set();
  for (const [key,digest] of Object.entries(reportPins)) {
    const reportName='s3-09-pc2-'+key+'-r1.json';
    const report=await pinned('.tools/'+reportName,digest);
    for (const edition of report.editions??[report]) {
      assert(!covered.has(edition.leagueId));
      const rows=edition.rows??edition.meetings;
      assert.equal(rows.length,edition.playedBo3);
      assert(rows.every(m=>m.directHit));
      for (const id of rows.flatMap(m=>m.mapIds)) {assert(!maps.has(id));maps.add(id);}
      covered.set(edition.leagueId,{reportName,sha256:digest,played:rows.length,exposed:edition.directlyExposed});
    }
  }
  assert.deepEqual([...covered.keys()].sort(),prior.editions.filter(e=>e.status==='native_metadata_without_complete_meeting_schedule')
    .map(e=>e.openDotaLeagueId).sort());
  const editions=prior.editions.map(e=>{
    const id=ids2026.get(e.name)??null;
    if (e.start.startsWith('2026') && Date.parse(e.start)<Date.parse(prior.cutoff)) {
      const p=provider.find(row=>row.id===id);
      assert(p && !/qualifier|play-in/i.test(p.name));
      assert(Math.abs(Date.parse(p.begin)-Date.parse(e.start))<86400000 && p.end.slice(0,10)===e.end);
    }
    return {name:e.name,start:e.start,end:e.end,leagueId:e.openDotaLeagueId,panda2026:id,
      status:covered.has(e.openDotaLeagueId)?'all_played_bo3_exposed':e.status,
      fullPlayedBo3:covered.get(e.openDotaLeagueId)?.played??e.fullPlayedBo3,
      upper:covered.has(e.openDotaLeagueId)?0:e.lastKnownUpper,evidence:covered.get(e.openDotaLeagueId)??null,
      previousCandidateIdChecks:e.replayedCandidateRegistryHits};
  });
  const knownIds=new Set(ids2026.values());
  const otherHigh=provider.filter(p=>!knownIds.has(p.id)&&p.stages.some(s=>['a','s'].includes(s.tier)));
  assert(otherHigh.every(p=>reviewedOther.some(r=>r.id===p.id)),'Unreviewed high-tier provider edition');
  const report={format:'bo3-pc2-year-calendar-close-v1',cutoff:prior.cutoff,priorSha,calendarSha,catalogueSha,
    calendar,catalogue,editions,providerOtherHighIds:otherHigh.map(p=>p.id),reviewedOther,
    nationalEvent:{name:'Esports Nations Cup',status:'postponed_to_november_2027',
      source:'https://www.esportsnationscup.com/en/press-releases/ef-postpones-enc-to-november-2027'},
    limitations:['Catalogue membership is assessed as observed, not historically known at the freeze.',
      'A PandaScore stage tier is not an event-level Tier 1 classification.',
      '1win Essence III is listed as Tier 1 in the main calendar but Tier 2 in the annual statistics table; its prior ceiling is zero.',
      'Search snippets also exposed some scores or placements for already screened or lower-tier 2026 events, including PREMIER SERIES and 1win events; no such evidence was used to admit meetings.'],
    priorPanel:prior.priorPanel.remainingPriorPanel,reconciledSchedules:covered.size,
    playedBo3:[...covered.values()].reduce((n,r)=>n+r.played,0),maps:maps.size,newIndependentCandidates:0,
    dl27Hold:prior.editions.find(e=>e.name==='DreamLeague Season 27').metadata.completeLookingGroupsWithoutDirectHit,
    independentlyAdmitted:0,registrationPerformed:false,scoringPerformed:false};
  const bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),editions.length,provider.length,report.playedBo3,report.maps);
}
