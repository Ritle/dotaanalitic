import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {visitPriorDisplays} from './bo5-placement-screen.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {exposureSnapshot,fromKeys,sharedExposure} from './shared-exposure.mjs';

const parent=['.tools/bo5-seven-historical-upper.json','8297f1060bc1aa2f43947577471220abf94a04df0e439423ebbddf54efcb7bdb'];
const receipts={
  annual:['2026-11-26T13:46:12.196Z','4d5beb6878fca175f1b56f6711a7a0d7a6e8a476ddccf21d192296ed05bdbd0f'],
  historical:['2026-11-26T15:02:59.066Z','6447fc534ab6a3cea204308fb420169c95d820e298ed7af272cbdeb06f8618e0']
};
// Finalist lists from the earlier BO3 calendar reviews. Order has no meaning.
const targets=[
  ['402736','DreamLeague Season 13','2020',['Evil Geniuses','Team Secret']],
  ['569333','WePlay AniMajor','2021',['Evil Geniuses','PSG.LGD']],
  ['669760','ESL One Stockholm Major 2022','2022',['OG','TSM']],
  ['699252','ESL One Malaysia 2022','2022',['OG','Team Aster']]
];
const columns=['Tournament','Organizer','Date','Prize Pool','Location','P# (Number of Participants)','Winner','Runner-up'];
const cells=s=>s.split('|').map(c=>c.replace(/\s+/g,' ').trim());
const one=items=>{assert.equal(items.length,1,'expected one matching source row');return items[0];};

export function readStanding(header,row,name,year,finalists) {
  assert.deepEqual(cells(header).slice(-8),columns,'standings headings');
  const fields=cells(row).slice(-8);
  assert.equal(fields.length,8);
  const [event,organizer,date,prize,location,participants,winner,runnerUp]=fields;
  assert.equal(event,name);
  assert(organizer && date.endsWith(', '+year) && /^\$[\d,]+$/.test(prize) && location && /^[1-9]\d*$/.test(participants));
  assert.equal(new Set(finalists).size,2);
  assert.deepEqual([winner,runnerUp].sort(),finalists.toSorted());
  return {event,date,participants:Number(participants),winner,runnerUp};
}

function annualSnippet(text,year) {
  const lines=text.split('\n');
  const url='https://liquipedia.net/dota2/Portal%3AStatistics/'+year;
  const i=one(lines.flatMap((line,index)=>line.trim().endsWith('('+url+')')?[index]:[]));
  assert(lines[i+1]?.includes('Crawled:'));
  return {url,parts:lines[i+1].split(' ... ')};
}

async function capture(sessions,archived) {
  const before='2026-11-27T23:18:02.000Z'; // Original archive flag, commit f0075c5.
  const bodies={};
  const counts=[];
  for(const root of [sessions,archived]) {
    counts.push(await visitPriorDisplays(root,process.cwd(),before,(body,timestamp,item)=>{
      for(const [key,[time,hash]] of Object.entries(receipts)){
        if(time!==timestamp || item.type!=='custom_tool_call_output' || sha(body)!==hash) continue;
        bodies[key]=JSON.parse(body);
      }
    }));
  }
  assert(counts.every(c=>c.malformed===0) && bodies.annual && bodies.historical);
  const text=bodies.annual[1].text;
  const annual21=annualSnippet(text,'2021'), annual22=annualSnippet(text,'2022');
  const historical=JSON.parse(bodies.historical[2].text);
  const headerIn=parts=>one(parts.filter(p=>p.trim().endsWith('Runner-up')));
  const calendar=await pinned(...parent);
  const scope=calendar.rows.filter(r=>r.status==='placement_review');
  assert.deepEqual(scope.map(r=>r.series).sort(),targets.map(t=>t[0]).sort());
  const rows=targets.map(([series,name,year,finalists])=>{
    const prior=one(scope.filter(r=>r.series===series));
    const parts=year==='2020'?historical:(year==='2021'?annual21:annual22).parts;
    const row=one(parts.filter(s=>cells(s).includes(name)));
    const header=headerIn(year==='2020'?historical:annual21.parts);
    return {series,pandaScore:prior.pandaScore,league:prior.league,...readStanding(header,row,name,year,finalists),
      rowSha256:sha(row),headerSha256:sha(header),receipt:year==='2020'?'historical':'annual',
      headerSource:year==='2022'?'sibling_annual_table':year==='2020'?'same_diagnostic_output':'same_table',
      tableUrl:year==='2020'?null:(year==='2021'?annual21:annual22).url};
  });
  return {format:'bo5-four-placement-rows-v1',parentSha256:parent[1],before,counts,receipts,rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,file,argument,...extra]=process.argv.slice(2);
  assert(file && argument && !extra.length);
  if(mode==='capture'){
    const report=await capture(join(argument,'sessions'),join(argument,'archived_sessions'));
    const bytes=JSON.stringify(report,null,2)+'\n';
    await writeFile(file,bytes,{flag:'wx'});
    console.log(sha(bytes));
  }else{
    assert(['review','record-hold'].includes(mode));
    const report=await pinned(file,argument);
    const scope=(await pinned(...parent)).rows.filter(r=>r.status==='placement_review');
    assert.equal(report.format,'bo5-four-placement-rows-v1');
    assert.equal(report.parentSha256,parent[1]);
    assert.deepEqual(report.receipts,receipts);
    assert.equal(sha(JSON.stringify(report.rows)),'8a652255227bb84b065a0ae535a3c3205d0d6bae94d73f4e968390a31ac590e7',
      'rows differ from the reviewed transcripts');
    assert.deepEqual(report.rows.map(r=>[r.series,r.pandaScore]),scope.map(r=>[r.series,r.pandaScore]));
    for(const [series,event,year,finalists] of targets){
      const row=one(report.rows.filter(r=>r.series===series));
      assert(row.event===event && row.date.endsWith(year));
      assert.deepEqual([row.winner,row.runnerUp].sort(),finalists.toSorted());
    }
    if(mode==='review'){
      console.log({verified:report.rows.length,sha256:argument});
      process.exit(0);
    }
    const keys=scope.flatMap(r=>[['opendota',r.series],['pandascore',r.pandaScore]].map(k=>JSON.stringify(k)));
    const snapshot=await exposureSnapshot('series-review',{bo5PlacementRows:argument},fromKeys([],keys));
    const state=await sharedExposure(process.env.RESEARCH_DATABASE_URL,snapshot);
    assert(state.revisions.includes(sha(snapshot)) && scope.every(r=>state.inventory.openDotaSeriesIds.includes(r.series)
      && state.inventory.pandaScoreMeetingIds.includes(r.pandaScore)));
    console.log({revision:sha(snapshot),revisions:state.revisions.length,heldFinals:scope.length});
  }
}
