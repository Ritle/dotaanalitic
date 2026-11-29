import assert from 'node:assert/strict';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sameIds} from './bo5-map-inventory.mjs';
import {requestSource} from './capture-winter-bo3-catalogues.mjs';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget} from '../../packages/ingestion/dist/index.js';

const inventory=['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'];
const november=['.tools/s3-09-bo5-prestart-sources.json','9d5708ada9c8f804ab0c14bab1b6fe9a0e7d301cadda282be21345aa15f78ff3'];
const bracket=['.tools/s309-bo5-finalist-bracket-replay-20261129.json','e8bb24b76ca0416631ca9e881b82901d508df728d4d66af510e36fee6fe37309'];
const files={
  2020:['bo3-2020-calendar'],2021:['bo3-2021-calendar'],2022:['bo3-2022-schedule','liquipedia-tier-list-crosscheck'],
  2023:['bo3-2023-schedule','bo3-earlier-elo'],2024:['bo3-2024-screen']
};
const finals=archive=>archive.meetings.filter(m=>['grand_final','final'].includes(m.round));
const urlFor=ids=>{
  const url=new URL('https://api.pandascore.co/dota2/matches');
  url.search=new URLSearchParams({'filter[id]':ids.join(','),per_page:'100',page:'1'});
  return url;
};

// The archived calendars retained begin_at (series/lobby time) but omitted scheduled_at.
export async function captureSchedules(){
  const ids=finals(await pinned(...inventory)).map(m=>m.id);
  assert(process.env.PANDASCORE_API_TOKEN && process.env.DATABASE_URL);
  const db=createDatabase(process.env.DATABASE_URL),url=urlFor(ids);
  try{
    const {bytes,fetchedAt}=await requestSource(url,fetch,{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},
      new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)));
    const rows=JSON.parse(bytes).map(m=>{
      assert(m.number_of_games===5 && Number.isSafeInteger(m.id) && Number.isSafeInteger(m.tournament_id));
      assert(m.scheduled_at===null || Number.isFinite(Date.parse(m.scheduled_at)));
      return {matchId:String(m.id),stage:String(m.tournament_id),scheduled:m.scheduled_at};
    });
    assert(sameIds(ids,rows.map(r=>r.matchId)));
    return {format:'bo5-retrospective-schedules-v1',url:url.href,fetchedAt,rawSha:sha(bytes),rows};
  }finally{await db.destroy();}
}

export function verifiedMapClock(meeting,metadata){
  if(!meeting.valveList || !meeting.openDotaSeriesId || !meeting.playedBeforeCutoff)
    return {firstMap:null,firstMapAt:null,nativeSeries:null};
  // The pinned inventory verified the unique whole series against the Valve map list.
  const maps=metadata.filter(x=>String(x.series_id)===meeting.openDotaSeriesId && String(x.leagueid)===meeting.leagueId)
    .sort((a,b)=>Number(a.start_time)-Number(b.start_time));
  assert.deepEqual(maps.map(x=>String(x.match_id)),meeting.mapIds);
  assert(maps.length>=3 && maps.length<=5 && new Set(meeting.mapIds).size===maps.length);
  assert(maps.every((x,i)=>Number(x.series_type)===2 && Number.isSafeInteger(Number(x.start_time)) &&
    Number(x.start_time)>0 && (!i || Number(x.start_time)>Number(maps[i-1].start_time))));
  return {nativeSeries:meeting.openDotaSeriesId,firstMap:meeting.mapIds[0],firstMapAt:new Date(Number(maps[0].start_time)*1000).toISOString()};
}

export async function buildCatalogue(scheduleFile,scheduleSha){
  const [archive,nov,saved,schedules]=await Promise.all([pinned(...inventory),pinned(...november),pinned(...bracket),pinned(scheduleFile,scheduleSha)]);
  const meetings=finals(archive),ids=meetings.map(m=>m.id),rows=[];
  assert(schedules.format==='bo5-retrospective-schedules-v1' && schedules.url===urlFor(ids).href &&
    sameIds(ids,schedules.rows.map(r=>r.matchId)));
  const inputs={inventory:inventory[1],november:november[1],bracket:bracket[1],schedules:scheduleSha,calendars:{}};
  for(const [year,names] of Object.entries(files)){
    const [calendar,extra]=await Promise.all(names.map(name=>{
      const path='.tools/s3-09-'+name+(name==='liquipedia-tier-list-crosscheck'?'':'-input')+'.json';
      inputs.calendars[path]=archive.inputs[path];return pinned(path,archive.inputs[path]);
    }));
    const metadata=(calendar.maps??calendar.openDota??extra.metadata).rows;
    const editions=calendar.editions??calendar.base.sources.map(s=>s.source);
    for(const m of meetings.filter(r=>r.year===year)){
      const source=editions.flatMap(e=>e.meetings?.rows.filter(x=>String(x.id)===m.id)??[]);
      assert.equal(source.length,1);
      const game=source[0],schedule=schedules.rows.find(r=>r.matchId===m.id);
      assert.equal(String(game.stage),schedule.stage);
      const row={matchId:m.id,stage:schedule.stage,teams:game.opponents?.map(t=>String(t.id))??[],
        edition:m.name,scheduled:schedule.scheduled,firstMap:null,firstMapAt:null,nativeSeries:null,nativeLeague:m.leagueId};
      Object.assign(row,verifiedMapClock(m,metadata));
      rows.push(row);
    }
  }
  const last=new Map(nov.pages.flatMap(p=>p.matches.map(m=>[m.id,m])));
  const ref=nov.winClock,win=last.get(ref.id);
  assert(win && saved.watch.matchId===ref.id && saved.watch.tournamentId===win.stage.providerTournamentId);
  const targets=saved.rows.filter(r=>String(r.id)===ref.id && String(r.tournament_id)===saved.watch.tournamentId);
  assert.equal(targets.length,1);
  for(const m of last.values()){
    const verified=m.id===ref.id;
    rows.push({matchId:m.id,stage:m.stage.providerTournamentId,edition:m.edition?.name??m.league.name,
      teams:verified?targets[0].opponents.map(o=>String(o.opponent.id)):m.teams.map(o=>o.providerTeamId),
      scheduled:m.scheduled,firstMap:verified?ref.firstMap:null,firstMapAt:verified?ref.firstMapAt:null,
      nativeSeries:verified?ref.series:null,nativeLeague:verified?ref.league:null});
  }
  assert.equal(new Set(rows.map(r=>r.matchId)).size,rows.length);
  const first=targets[0].games.filter(g=>g.position===1);
  assert.equal(first.length,1);
  return {format:'bo5-bound-map-clocks-v1',inputs,rows,archiveReceipt:{matchId:ref.id,
    bracketFetched:saved.source.fetchedAt,providerFirstMapAt:first[0].begin_at,bracketSha:saved.source.payloadSha256}};
}
