import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {bindingV2Sha as sha} from '../../tools/research/conditional-tournament-binding-v2.mjs';
import {catalogStatus,catalogUrls,readDl31SchedulePolicy} from '../../tools/research/check-dl31-catalogs.mjs';
import {prepareDl31Schedule,reviewDl31Schedule} from '../../tools/research/review-dl31-schedule.mjs';
import {verifyDl31Report} from '../../tools/research/verify-dl31-report.mjs';
import {swissFinalPageUrl} from '../../tools/research/review-dl30-swiss-played-maps.mjs';

export async function makeDl31SyntheticCapture(directory,meetingIds = ['1','2']) {
  const put = async (file,value) => {
    const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    await writeFile(join(directory,file),bytes);
    return sha(bytes);
  };

  const checkedAt = '2027-01-19T13:05:00.000Z';
  const fetchedAt = '2027-01-19T13:04:00.000Z';
  const page = {number:'1',size:'100',total:String(meetingIds.length),hasNext:false};
  const edition = {id:700,league_id:4125,league:{id:4125},videogame:{slug:'dota-2'},
    season:31,year:2027,slug:'dreamleague-31-2027',name:null,tournaments:[
      {id:701,name:'Group Stage',league_id:4125,serie_id:700},
      {id:702,name:'Playoffs',league_id:4125,serie_id:700},
    ]};
  const sources = {
    valve:{url:catalogUrls.valve,fetchedAt,
      sha256:await put('valve',{infos:[{league_id:123,name:'DreamLeague Season 31'}]}),ids:['123']},
    opendota:{url:catalogUrls.opendota,fetchedAt,
      sha256:await put('opendota',[{leagueid:123,name:'DreamLeague Season 31',tier:'professional'}]),ids:['123']},
    editions:{url:catalogUrls.editions,fetchedAt,sha256:await put('editions',[edition]),ids:['700'],page:{...page,total:'1'}},
  };
  const report = {format:'dl31-catalog-precheck-v1',status:catalogStatus(sources),registrationPerformed:false,
    directory:'.tools/original-location',checkedAt,sources};

  const {proposal,policy,proposalSha256,policySha256} = await readDl31SchedulePolicy();
  const organizerSha256 = await put('organizer','Synthetic organizer schedule');
  const organizer = {format:'dl31-organizer-schedule-review-v2',sourceUrl:'https://pro.eslgaming.com/dreamleague/',
    sourceSha256:organizerSha256,editionId:'700',
    stages:[{id:'701',role:'main_group_stage'},{id:'702',role:'main_playoffs'}],
    fixtures:[
      ...meetingIds.slice(0,-1).map((_,index) => ({
        slot:'Group A / '+(index+1),stageId:'701',bestOf:2,teamIds:['11','12'],
        scheduledAt:new Date(Date.parse('2027-01-20T11:00:00Z')+index*3_600_000).toISOString(),
      })),
      {slot:'Final',stageId:'702',scheduledAt:'2027-01-31T12:00:00Z',bestOf:5,teamIds:['13','14']},
    ]};
  const reviewSha256 = await put('organizer-review.json',organizer);
  const review = prepareDl31Schedule(proposal.scope,organizer,edition,organizerSha256);
  const body = organizer.fixtures.map((row,index) => ({id:Number(meetingIds[index]),league_id:4125,serie_id:700,tournament_id:row.stageId,
    videogame:{slug:'dota-2'},number_of_games:row.bestOf,status:'not_started',scheduled_at:row.scheduledAt,
    opponents:row.teamIds.map(id => ({type:'Team',opponent:{id}}))}));
  const schedulePages = [];
  const computed = await reviewDl31Schedule(review,proposal.window,policy,async url => {
    schedulePages.push({url:url.href,file:'schedule-1',fetchedAt,sha256:await put('schedule-1',body),page});
    return {body,page,fetchedAt};
  });
  report.schedule = {...computed,proposalSha256,policySha256,organizerSha256,reviewSha256,schedulePages};
  return {directory,report,put,save:() => put('report.json',report),verify:digest => verifyDl31Report(directory,digest)};
}

export function pc2R4ReviewArgs(schedule,...packageArgs) {
  return [...schedule,'.tools/s304-hero-fit-r1/artifact.json',
    '../../.tools/pc2-h2-cross-pc-exclusions-20261205/s304-dl30-local-series-review-2026-11-22T22-31-14-197Z.json',
    '8b747015d726a0bdf99bbdfdb47bb62c4247237c24da0463f74967fe6d15646a',
    '.tools/pc2-h2-local-exposure-20261211.json','60eae30a0958003cbe238ea64c5c2e7d68262cd7bd1abd5ccc035307ff5feb1f',
    ...packageArgs];
}

export function withSyntheticPcExposure(report,extra,capturedAt=report.capturedAt) {
  return {...report,capturedAt,mapIds:[...report.mapIds,...extra.mapIds],seriesKeys:[
    ...report.seriesKeys,
    ...extra.openDotaSeriesIds.map(id => JSON.stringify(['opendota',id])),
    ...extra.pandaScoreMeetingIds.map(id => JSON.stringify(['pandascore',id])),
  ],summary:{
    maps:report.summary.maps+extra.mapIds.length,
    openDotaSeries:report.summary.openDotaSeries+extra.openDotaSeriesIds.length,
    pandaScoreSeries:report.summary.pandaScoreSeries+extra.pandaScoreMeetingIds.length,
  }};
}

export function makeDl31SyntheticFinalObservation(report,receiptSha256,playedSlots) {
  const fetchedAt = '2027-02-02T03:00:00.000Z';
  const observedAt = '2027-02-02T04:00:00.000Z';
  const inventory = {mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};
  const revisions = [sha('synthetic final registry')];
  const shared = {observedAt,revisions,inventory};
  const native = {registrationSha256:receiptSha256,leagueId:report.sources.opendota.ids[0],
    valveObservedAt:fetchedAt,exposure:{observedAt,revisions,inventorySha256:sha(JSON.stringify(inventory))},
    unmatchedFirstArchiveMapIds:[],series:playedSlots.map(({valveNodeId,mapIds,openDotaSeriesId}) => ({
      valveNodeId,bestOf:2,mapIds,openDotaSeriesIds:[openDotaSeriesId],reasons:[],
    }))};
  const played = new Map(playedSlots.map(slot => [slot.meetingId,slot]));
  const rows = report.schedule.series.map(meeting => {
    const observed = played.get(meeting.matchId);
    const matchId = Number(meeting.matchId);
    const start = Date.parse(meeting.scheduledAt);
    const games = observed?.mapIds.map((mapId,index) => ({
      id:matchId*10+index+1,match_id:matchId,position:index+1,status:'finished',finished:true,forfeit:false,
      begin_at:new Date(start+index*1_800_000).toISOString(),
      end_at:new Date(start+index*1_800_000+1_200_000).toISOString(),
      winner:{id:Number(meeting.teamIds[index%2]),type:'Team'},dota_match_id:mapId,
    })) ?? [];
    return {id:matchId,serie_id:Number(report.sources.editions.ids[0]),league_id:4125,
      tournament_id:Number(meeting.stageId),videogame:{slug:'dota-2'},name:null,match_type:'best_of',
      number_of_games:meeting.bestOf,status:observed?'finished':'canceled',forfeit:!observed,
      opponents:meeting.teamIds.map(id=>({type:'Team',opponent:{id:Number(id),name:null}})),games};
  });
  const content = new Map();
  const pages = report.schedule.stages.map(({id:stageId}) => {
    const stageRows = rows.filter(row=>String(row.tournament_id)===stageId).sort((a,b)=>a.id-b.id);
    const bytes = Buffer.from(JSON.stringify(stageRows));
    const bodySha256 = sha(bytes);
    content.set(bodySha256,bytes);
    return {stageId,httpStatus:200,url:swissFinalPageUrl(stageId,1).href,page:1,perPage:100,total:stageRows.length,
      hasNext:false,fetchedAt,bodySha256};
  });
  const manifest = {format:'dl31-panda-final-pages-v1',receiptSha256,pages};
  return {native,shared,manifest,loadBody:digest=>content.get(digest)};
}
