import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {projectBlastSlots} from './bo3-early-2027-capacity.mjs';

const DIR='.tools/epl-monitor-preparation/';
const BASE=DIR+'blast-x-binding-20261210-';
const FORMAT='docs/evidence/s3-09-bo3-early-2027-format-sources.json';
const PUBLIC_BRACKET='https://blast.tv/dota/tournaments/blast-slam-x/series';
const STAGES=new Map([['Group A',['group-a',5]],['Group B',['group-b',5]],['Group C',['group-c',5]],
  ['Group D',['group-d',5]],['Seeding Matches',['seeding',2]],['Last Chance',['last-chance',2]],
  ['Playoffs',['playoffs',10]]]);
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
const clock=s=>typeof s==='string'&&/^2027-02-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)&&
  Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
const id=s=>((typeof s==='string'||Number.isSafeInteger(s))&&/^[1-9]\d{0,18}$/.test(String(s)))?String(s):null;
const pos=s=>s.toLowerCase().replace(/ /g,'-');

function visiblePositions(html){
  return [...html.matchAll(/<span class="text-neutral font-style-body-b3">((?:<span>[\s\S]*?<\/span>)?[^<>]+)<\/span>/g)]
    .map(([,raw])=>{
      const label=raw.replace(/<!--[\s\S]*?-->|<[^>]*>/g,'').trim();
      const group=/^Group ([A-D])\s*\u00b7\s*(.+)$/.exec(label);
      if(group)return 'group-'+group[1].toLowerCase()+'/'+pos(group[2]);
      const stage=label.startsWith('Seeding Match ')?'seeding':label.startsWith('Match ')?'last-chance':'playoffs';
      return stage+'/'+pos(label);
    }).sort();
}

// Public JSON chunks serialized by the official page. Parse the JSON literals
// and follow only route/fixture references. Never execute embedded JavaScript.
function officialTable(html){
  assert(Buffer.byteLength(html)<=2*1024*1024,'organizer HTML too large');
  const raw=[...html.matchAll(/window\.__reactRouterContext\.streamController\.enqueue\(("(?:\\.|[^"\\])*")\);/g)];
  assert(raw.length>0&&raw.length<=100,'unexpected organizer payload');
  const chunks=raw.map(x=>JSON.parse(x[1]).trim());
  const table=JSON.parse(chunks.shift()), promises=new Map();
  assert(Array.isArray(table));
  for(const s of chunks){
    const m=/^([PE])(\d+):([\s\S]+)$/.exec(s);
    assert(m&&!promises.has(m[2]),'invalid or repeated organizer chunk');
    const value=JSON.parse(m[3]), ref=Array.isArray(value)?table.length:value;
    if(Array.isArray(value))table.push(...value);
    promises.set(m[2],{resolved:m[1]==='P',ref});
  }
  assert(table.length<=50000,'organizer payload table too large');
  const at=i=>{
    if(i===-5)return null;
    assert(Number.isSafeInteger(i)&&i>=0&&i<table.length,'organizer payload reference out of bounds');
    return table[i];
  };
  const object=i=>{
    const v=at(i);
    assert(v&&typeof v==='object'&&!Array.isArray(v),'invalid organizer object reference');
    const fields=Object.entries(v).map(([k,ref])=>{
      assert(/^_\d+$/.test(k),'invalid organizer object key');
      const key=at(Number(k.slice(1)));
      assert(typeof key==='string','invalid organizer key reference');
      return [key,ref];
    });
    assert(new Set(fields.map(([k])=>k)).size===fields.length,'duplicate organizer object field');
    return Object.fromEntries(fields);
  };
  return {at,object,promises};
}

export function projectOfficialSlotIds(html){
  const {at,object,promises}=officialTable(html);
  const loader=object(object(0).loaderData);
  const views=Object.keys(loader).filter(k=>k.endsWith('.$tournamentId_.$view'));
  assert.equal(views.length,1,'missing or ambiguous tournament route');
  const route=object(loader[views[0]]), edition=object(route.tournament);
  assert(at(route.gameId)==='dota'&&at(edition.name)==='BLAST SLAM X'&&at(edition.id)==='blast-slam-x'&&
    at(edition.externalId)===null,'unexpected official edition');
  const ref=at(route.tournamentBracketsPromise);
  assert(Array.isArray(ref)&&ref[0]==='P'&&ref.length===2,'invalid bracket promise');
  const resolved=promises.get(String(ref[1]));
  assert(resolved?.resolved,'bracket unavailable');
  const groups=at(resolved.ref);
  assert(Array.isArray(groups)&&groups.length===STAGES.size,'official bracket stage count changed');
  const slots=[], stages=[];
  for(const grp of groups){
    const stage=object(grp),name=at(stage.label),config=STAGES.get(name),organizerStageUuid=at(stage.tournamentUuid);
    assert(config&&at(stage.tournamentName)===name&&at(stage.parentTournamentName)==='BLAST SLAM X'&&uuid(organizerStageUuid),
      'invalid official stage');
    const [stageKey,count]=config,matches=at(stage.matches);
    assert(Array.isArray(matches)&&matches.length===count,'official stage slot count changed');
    stages.push({stage:stageKey,stageName:name,organizerStageUuid,slots:count});
    for(const entry of matches){
      const n=object(entry),label=at(n.name),organizerSlotUuid=at(n.uuid),type=at(n.type),displayTime=at(n.timeOfSeries);
      assert(uuid(organizerSlotUuid)&&typeof label==='string'&&/^[A-Za-z0-9 ]+$/.test(label)&&clock(displayTime),
        'invalid official fixture metadata');
      assert(type===(stageKey==='playoffs'&&label==='Grand Final'?'BO5':'BO3'),'organizer fixture format changed');
      const maps=at(n.maps);
      assert(at(n.teamA)===null&&at(n.teamB)===null&&Array.isArray(maps)&&maps.length===0&&
        at(n.isLive)===false&&at(n.isCompleted)===false,'draft no longer contains only placeholder fixtures');
      const position=stageKey+'/'+pos(label);
      slots.push({position,stage:stageKey,label,organizerStageUuid,organizerSlotUuid,format:type,lockout:true,
        displayedAtUtc:displayTime,confirmedScheduledAtUtc:null,deadlineAtUtc:null,
        pandaScoreFixtureId:null,valveNodeId:null,valveSeriesId:null,openDotaSeriesId:null,eligible:false});
    }
  }
  assert(new Set(stages.map(s=>s.stage)).size===STAGES.size&&new Set(stages.map(s=>s.organizerStageUuid)).size===STAGES.size,
    'duplicate official stage');
  assert(slots.length===34&&new Set(slots.map(r=>r.position)).size===34&&new Set(slots.map(r=>r.organizerSlotUuid)).size===34&&
    slots.filter(r=>r.format==='BO5').length===1,'duplicate or incomplete official fixture positions');
  const clocks=[...Map.groupBy(slots,r=>r.displayedAtUtc)].map(([displayedAtUtc,group])=>({displayedAtUtc,slots:group.length}));
  assert(clocks.every(c=>c.slots>1),'organizer clock pattern changed, review before accepting a new snapshot');
  return {edition:'blast-slam-x',stages,slots,placeholderClocks:clocks};
}

function completePage(page,rows){
  assert(Array.isArray(rows)&&page?.number==='1'&&page.size==='100'&&page.total===String(rows.length)&&
    rows.length<=100&&page.hasNext===false,'incomplete PandaScore catalogue');
}
async function assertPinned(path,expected){
  const bytes=await readFile(path);
  assert.equal(sha(bytes),expected,'source digest mismatch: '+path);
  return bytes;
}
const checkedSource=(ref,file)=>{
  assert(ref.status==='ok'&&new Date(ref.fetchedAt).toISOString()===ref.fetchedAt,'unavailable source');
  return assertPinned(BASE+file+'.source',ref.sha256);
};

async function build(){
  const [format,capture,grid,dated]=await Promise.all([
    readFile(FORMAT).then(JSON.parse),
    assertPinned(BASE+'manifest.json','5e18da6b1642ec87f5f4e4c200fcd60c863629c638a45b9c28fe48813021c2e7').then(JSON.parse),
    assertPinned(BASE+'grid-manifest.json','7fcef7c6f5006fb9470c4d44ba863bcd87440423eff6c7a9e6e0e16289ceeaf1').then(JSON.parse),
    assertPinned(BASE+'panda-date-manifest.json','dcaaffe28dd8f43d74471184caf60a75f5dc9d6ebb3e839e21a7e52c43f469b3').then(JSON.parse)
  ]);
  assert(format.blastSlamX.lockout&&capture.format==='blast-x-catalog-capture-v1'&&grid.format==='blast-x-grid-capture-v1'&&
    dated.format==='blast-x-panda-date-capture-v1'&&capture.sources.official.url===PUBLIC_BRACKET);
  const [older,current,valve,open,panda,gridValve,stratz,pandaDate]=await Promise.all([
    assertPinned(DIR+'blast-slam-x-series-public-20261210.html',format.blastSlamX.officialBracketBodySha256),
    checkedSource(capture.sources.official,'official'),checkedSource(capture.sources.valve,'valve').then(JSON.parse),
    checkedSource(capture.sources.opendota,'opendota').then(JSON.parse),checkedSource(capture.sources.panda,'panda').then(JSON.parse),
    checkedSource(grid.sources.valve,'valve-grid').then(JSON.parse),checkedSource(grid.sources.stratz,'stratz-grid').then(JSON.parse),
    checkedSource(dated,'panda-date').then(JSON.parse)
  ]);
  const projected=projectOfficialSlotIds(current.toString('utf8'));
  assert.deepEqual(projectBlastSlots(current.toString('utf8')),format.blastSlamX.publishedSlotCounts);
  assert.deepEqual(visiblePositions(current.toString('utf8')),projected.slots.map(r=>r.position).sort(),
    'public bracket positions differ from structured slot IDs');
  assert.deepEqual(projectOfficialSlotIds(older.toString('utf8')),projected,'organizer slot data changed between captures');
  completePage(capture.sources.panda.page,panda);
  completePage(dated.page,pandaDate);
  const name=/^blast slam x(?:: lockout)?$/i;
  const v=valve.infos.filter(r=>name.test(r.name)),o=open.filter(r=>name.test(r.name));
  assert(v.length===1&&o.length===1&&id(v[0].league_id)===id(o[0].leagueid)&&id(o[0].leagueid)==='20682',
    'native league catalogue conflict');
  assert(id(gridValve.info.league_id)==='20682'&&name.test(gridValve.info.name)&&Array.isArray(gridValve.node_groups)&&
    Array.isArray(gridValve.series_infos)&&!gridValve.node_groups.length&&!gridValve.series_infos.length,
    'native bracket no longer empty, review fixture mapping');
  assert(!stratz.errors&&stratz.data.league===null,'STRATZ league became available or is unverified');
  assert(!panda.some(r=>/blast[- ]slam[- ](?:x|10)(?:[- ]|$)/i.test([r.slug,r.full_name].join(' ')))&&
    !pandaDate.length,'PandaScore new stage evidence requires review');
  const refs={...capture.sources,valveGrid:grid.sources.valve,stratzGrid:grid.sources.stratz,pandaFebruary:dated};
  return {format:'blast-x-official-slot-binding-draft-v1',scope:'official_position_ids_not_canonical_fixture_crosswalk',
    organizer:{...projected,confirmedBo3:projected.slots.filter(r=>r.format==='BO3').length,confirmedBo5:1,
      earlierPageSha256:sha(older),identicalSlotProjectionAcrossCaptures:true},
    native:{leagueId:'20682',name:v[0].name,openDotaTier:o[0].tier,organizerExternalLeagueLink:null,
      valveNodeCount:0,valveSeriesInfoCount:0,stratzLeague:null,valveAdvertisedWindowUtc:
        [gridValve.info.start_timestamp,gridValve.info.end_timestamp].map(t=>new Date(t*1000).toISOString())},
    pandaScore:{searchedEditionRows:panda.length,matchingEditionIds:[],februaryStageRows:pandaDate.length,verifiedFixtureIds:0},
    sources:Object.fromEntries(Object.entries(refs).map(([key,{url,sha256,fetchedAt}])=>[key,{url,sha256,fetchedAt}])),
    confirmedDeadlines:0,canonicalCrossProviderBindings:0,r2FixtureOverlapEvaluable:false,
    registrationPerformed:false,scoringPerformed:false,targetOutcomesRead:false,workingDatabaseWrites:0};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'output file required');
  const report=await build(),body=json(report);
  await writeFile(out,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),organizerSlots:report.organizer.slots.length,bo3:report.organizer.confirmedBo3,
    native:report.native,panda:report.pandaScore,canonicalCrossProviderBindings:0,confirmedDeadlines:0}));
}
