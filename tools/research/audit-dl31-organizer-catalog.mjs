import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {candidates} from './check-dl31-catalogs.mjs';

const DIR='.tools/epl-monitor-preparation/';
const BASE=DIR+'dl31-public-recheck-20261210-';
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
const season31=/\bdream[\s-]*league(?:(?:[\s-]+season)?[\s-]*(?:s[\s-]*)?31)(?!\d)(?=$|[\s:_-])/i;
const formatHint=/\bbo[1-5]\b|\bbest[ -]+of[ -]+(?:one|two|three|four|five|[1-5])\b|\b(?:two|four|[24]) groups of\b/i;
export const fallbackValveSha='0053214099f770df990339504a1ec1762816e59b18ba679e5f4c880079b2a0ef';

function visible(html){
  return html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ')
    .replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/g,' ')
    .replace(/&ndash;|&#8211;|[\u2013\u2014]/gi,'-').replace(/\s+/g,' ');
}
function section(text,begin,end){
  const first=text.indexOf(begin),last=text.indexOf(end,first+begin.length);
  assert(first>=0&&last>first,'DreamLeague 31 section missing or changed');
  return text.slice(first,last);
}
export function scanOrganizer(articleHtml,calendarHtml){
  const article=section(visible(articleHtml),'ESL Pro Tour Season 26/27 DreamLeague Season 31','ESL Pro Tour Season 26/27 ESL One Europe');
  const card=section(visible(calendarHtml),'Season 31 Jan 20','Finished EUROPE');
  const main=article.split('Qualifiers:')[0];
  // A new detail requires review of its scope rather than accepting any BO3 token.
  const mainDates=main.includes('Tournament Dates: Jan 20 - 31')&&card.includes('Jan 20 - 31');
  const singleStage=main.includes('One Groupstage into Double Elimination Playoffs')&&
    card.includes('single groupstage format into a double elimination playoffs');
  const teams=card.includes('16 Teams')?16:null;
  assert(mainDates&&singleStage&&teams===16,'review changed official edition evidence');
  return {dates:['2027-01-20','2027-01-31'],teams,structure:'one_group_stage_then_double_elimination',
    groupSeriesFormat:formatHint.test(main)||formatHint.test(card)?'new_format_detail_requires_review':'not_stated',
    qualifierDatesExcluded:['2027-01-02','2027-01-08'],confirmedGroupBo3:null};
}

export function checkDatedPanda(rows,page){
  assert(Array.isArray(rows)&&page?.number==='1'&&page?.size==='100'&&page?.total===String(rows.length)&&
    rows.length<=100&&page?.hasNext===false,'incomplete PandaScore date search');
  const exact=rows.filter(r=>season31.test([r.serie?.full_name,r.serie?.slug,r.name,r.slug].filter(Boolean).join(' ')));
  return {readRows:rows.length,season31StageMentions:exact.length};
}

async function pinned(path,expected){
  const bytes=await readFile(path);
  assert.equal(sha(bytes),expected,'source digest mismatch: '+path);
  return bytes;
}

async function build(){
  const [cap,retry,previous]=await Promise.all([
    pinned(BASE+'manifest.json','20eef75dbcc3290c508e8fe5a4f5ae6664fd7f10ed7a5564a2ce64be513e1aab').then(JSON.parse),
    pinned(BASE+'retry-manifest.json','6073d52bf17bfd15da80a6be694bfa1d385cfa8f4fd2446240c21fa63c98941f').then(JSON.parse),
    pinned(DIR+'blast-x-binding-20261210-manifest.json','5e18da6b1642ec87f5f4e4c200fcd60c863629c638a45b9c28fe48813021c2e7').then(JSON.parse)
  ]);
  assert(cap.format==='dl31-public-catalog-capture-v1'&&retry.format==='dl31-public-catalog-retry-v1');
  const source=(key)=>{
    const ref=cap.sources[key];
    assert(ref.status==='ok'&&new Date(ref.fetchedAt).toISOString()===ref.fetchedAt,'source not checked: '+key);
    return pinned(BASE+key+'.source',ref.sha256);
  };
  const direct=retry.sources.eventPage, lastValve=previous.sources.valve;
  const badValveSha='74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b';
  assert(lastValve.status==='ok'&&lastValve.sha256===fallbackValveSha);
  const [article,calendar,open,edi,dated,valve,badValve]=await Promise.all([
    source('organizer'),source('season'),source('opendota').then(JSON.parse),source('editions').then(JSON.parse),
    source('pandaDate').then(JSON.parse),pinned(DIR+'blast-x-binding-20261210-valve.source',fallbackValveSha).then(JSON.parse),
    pinned(BASE+'valve-curl.source',badValveSha).then(JSON.parse),pinned(BASE+'event-page-retry.source',direct.sha256)
  ]);
  assert.equal(badValve,null,'later Valve response has data; review new observation');
  assert(direct.status===301&&direct.location==='https://pro.eslgaming.com/dreamleague','recheck new ESL event page');
  const organizers=scanOrganizer(article.toString('utf8'),calendar.toString('utf8'));
  const ids={
    valve:{basis:'earlier_successful_catalogue',readRows:valve.infos.length,mainIds:candidates('valve',valve),
      titleMentions:valve.infos.filter(r=>season31.test(r.name)).length},
    openDota:{basis:'latest_checked_catalogue',readRows:open.length,mainIds:candidates('opendota',open),
      titleMentions:open.filter(r=>season31.test(r.name)).length},
    pandaScore:{basis:'league_4125_season_31_and_date_catalogues',editionRows:edi.length,
      mainIds:candidates('editions',edi,cap.sources.editions.page),...checkDatedPanda(dated,cap.sources.pandaDate.page)}
  };
  const held=Object.values(ids).every(x=>x.mainIds.length===0)&&ids.valve.titleMentions===0&&
    ids.openDota.titleMentions===0&&ids.pandaScore.season31StageMentions===0&&organizers.groupSeriesFormat==='not_stated';
  const refs={organizer:cap.sources.organizer,season:cap.sources.season,directEvent:direct,
    lastSuccessfulValve:lastValve,latestValve:{...lastValve,fetchedAt:'2026-12-10T01:14:16.290Z',status:'invalid_null_payload',sha256:badValveSha},
    opendota:cap.sources.opendota,editions:cap.sources.editions,pandaDate:cap.sources.pandaDate};
  return {format:'dl31-organizer-catalog-audit-v1',status:held?'await_organizer_format_and_canonical_ids':'new_metadata_requires_review',
    organizer:{...organizers,directEventPage:{httpStatus:direct.status,redirectsTo:direct.location}},catalogues:ids,
    sourceReceipts:Object.fromEntries(Object.entries(refs).map(([k,{url,status,fetchedAt,sha256}])=>[k,{url,status,fetchedAt,sha256}])),
    reviewedFixtureIds:0,verifiedFirstScheduledAt:null,scheduleCrosswalkAttempted:false,
    outcomeRequests:0,workingDatabaseWrites:0,registered:false,predictiveGateChanged:false};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'output file required');
  const audit=await build(),body=json(audit);
  await writeFile(out,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),status:audit.status,organizer:audit.organizer,catalogues:audit.catalogues,
    reviewedFixtureIds:0,verifiedFirstScheduledAt:null}));
}
