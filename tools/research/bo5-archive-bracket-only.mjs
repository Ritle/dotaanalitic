import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {bracketReplay} from './bo5-bracket-only.mjs';
import {verifyPage,sourceQuery} from './bo3-fresh-paired-source.mjs';

const inputs={
  prior:['.tools/s3-09-bo5-bracket-only.json','4a8ee14cbf8c1b136fcfc588439814e0cd4de137106766a59f2a313e4b4b53d8'],
  temporal:['.tools/s3-09-bo5-temporal-bracket.json','20fb9d62eb47507d36a473ca189587437ac2fc15bf1dcf61d4d318284c5e7235'],
  brackets:['.tools/s3-09-bo5-bracket-gaps.json','c1d238e73ed7569269167ad3146ad2f5b7a67d661d25fee2691706ad1e04e2ed'],
  ten:['.tools/s3-09-bo5-ten-final-history.json','897e04e9950a34d33eebcdf62a0590079d4318635608dbe2c7ac7db67a187c33'],
  history:['.tools/s3-09-bo5-historical-rest.json','1167d0365f88f13cc6566a6c3d753a3a611e739055ba9437a6ada7b943ee81ee'],
  expanded:['.tools/s3-09-bo5-expanded-brackets.json','4f8dcff38ba47f641f39850946eeef07cfecd75b5f1318b63b8ec264aa7a3112'],
  eplMaps:['.tools/bo5-epl-editions.json','d62f295ae6f3a81e8cfbea814bc9559c41df755672c8050a26202311695c7606']
};
const newLeagues=['11517','12245','12964','14173','14388'];
const file=id=>'.tools/bo5-final-series-clock-'+id+'.json';
const url=id=>'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+id+'&delay_seconds=0';
const iso=t=>new Date(t*1000).toISOString();
const one=items=>{assert.equal(items.length,1,'expected exactly one match');return items[0];};

function project(raw,id) {
  assert.equal(String(raw.info.league_id),id);
  assert(raw.series_infos.length>0);
  return raw.series_infos.map(s=>{
    assert(Number.isSafeInteger(s.start_time) && s.start_time>0);
    return {id:String(s.series_id),start:s.start_time,type:s.series_type,maps:(s.match_ids??[]).map(String)};
  });
}

async function capture() {
  for(const id of newLeagues) {
    try {const previous=JSON.parse(await readFile(file(id)));assert.equal(previous.url,url(id));continue;}
    catch(e) {if(e.code!=='ENOENT') throw e;}
    await delay(1000);
    const res=await fetch(url(id),{redirect:'error',signal:AbortSignal.timeout(30000)});
    assert.equal(res.status,200,'Valve HTTP '+res.status);
    const body=Buffer.from(await res.arrayBuffer());
    const receipt={url:url(id),fetchedAt:new Date().toISOString(),rawSha256:sha(body),series:project(JSON.parse(body),id)};
    await writeFile(file(id),JSON.stringify(receipt)+'\n',{flag:'wx'});
  }
}

export function verifyFinal(target,series,maps) {
  const final=one(series.filter(s=>s.id===target.series)), lastStart=Math.max(...series.map(s=>s.start));
  assert(final.type===2 && final.maps.length>=3 && final.maps.length<=5);
  assert.deepEqual(final.maps,target.maps);
  assert.equal(new Set(final.maps).size,final.maps.length);
  assert.equal(iso(final.start),target.start);
  let end=0;
  const observations=maps.filter(m=>m.series===target.series && m.league===target.league).toSorted((a,b)=>a.start-b.start);
  assert.deepEqual(observations.map(m=>m.id),target.maps);
  assert.equal(observations[0].start,final.start);
  for(const m of observations) {
    assert(Number.isSafeInteger(m.start) && m.start>=end && Number.isSafeInteger(m.duration) && m.duration>0);
    end=m.start+m.duration;
  }
  const latest=series.filter(s=>s.start===lastStart);
  const isTerminal=latest.length===1 && latest[0].id===final.id;
  return {series:final.id,league:target.league,lastMap:final.maps.at(-1),finalEndedAt:iso(end),
    endedAt:isTerminal?iso(end):null,latestSeries:latest.map(s=>s.id),latestStart:iso(lastStart),
    reason:isTerminal?null:'final_does_not_uniquely_close_league'};
}

export function replay(rows,clocks) {
  return bracketReplay(rows,clocks).map(r=>({series:r.series,edition:r.edition,group:r.group,stage:r.stage,
    start:r.start,original:r.original,training:r.stageTraining,upperWins:r.upperWins,lowerWins:r.lowerWins,
    upperWon:r.upperWon,probability:r.bracketOnly}));
}

export function summarize(rows) {
  const score=neutral=>{
    const {reliability,...metrics}=forecastMetrics(rows.map(r=>({probability:neutral?0.5:r.probability,teamAWon:r.upperWon})));
    return metrics;
  };
  return {withHistory:rows.filter(r=>r.training.length>0).length,branch:score(false),neutral:score(true)};
}

async function run() {
  const sources={...inputs};
  const load=async(name,pin)=>{sources[name]=pin;return pinned(...pin);};
  const [prior,temporal,brackets,ten,history,expanded,eplMaps]=await Promise.all(Object.values(inputs).map(p=>pinned(...p)));
  assert(prior.penalty===4 && prior.independent===false && prior.deployable===false && brackets.rows.length===28);
  const reserve=await load('archive',ten.inputs.archive);
  const recent=await load('recent',ten.inputs.replay);
  const maps=[];
  for(const index of [1,2,4,5,6]) {
    const archive=await load('mapArchive'+index,history.inputs[index]);
    const catalog=archive.maps??archive.metadata??archive.openDota;
    maps.push(...catalog.rows.map(m=>({id:m.match_id,league:String(m.leagueid),series:String(m.series_id),
      start:Number(m.start_time),duration:m.duration})));
  }
  maps.push(...verifyPage(eplMaps,sourceQuery('editions',['17381'])).map(m=>({...m,start:m.start_time})));
  const clocks={...temporal.clocks}, observations=[];
  for(const b of brackets.rows) {
    assert(b.completedBeforeFinal && b.upper!==b.lower && [b.upper,b.lower].includes(b.winner));
    const upperWon=b.upper===b.winner;
    const known=temporal.rows.find(r=>r.series===b.series);
    assert.equal(Boolean(known),b.probabilityUpper!==null);
    if(known) {
      assert(known.upperWon===upperWon && known.edition===b.edition && known.stage===b.stage);
      observations.push({...known,original:true});
      continue;
    }
    const t=one(ten.rows.filter(r=>r.series===b.series));
    const archived=reserve.meetings.filter(m=>m.openDotaSeriesId===b.series);
    const meeting=archived.length?one(archived):one(recent.rows.filter(r=>r.id===b.series));
    const league=meeting.leagueId??meeting.league;
    assert(t.firstMap===meeting.mapIds[0] && t.edition===b.edition && b.stage==='main' && !Object.hasOwn(clocks,league));
    let series;
    if(newLeagues.includes(league)) {
      const bytes=await readFile(file(league)), receipt=JSON.parse(bytes);
      assert(receipt.url===url(league) && /^[0-9a-f]{64}$/.test(receipt.rawSha256) && Number.isFinite(Date.parse(receipt.fetchedAt)));
      sources['valve'+league]=[file(league),sha(bytes)];
      series=receipt.series;
    } else {
      series=project(await load('valve'+league,expanded.sources[league]),league);
    }
    clocks[league]=verifyFinal({...t,league,maps:meeting.mapIds},series,maps);
    observations.push({series:b.series,group:league,edition:t.edition,stage:b.stage,start:t.start,upperWon,original:false});
  }
  const originals=observations.filter(r=>r.original);
  assert(originals.length===18 && prior.rows.length===18);
  for(const row of replay(originals,clocks)) {
    const frozen=one(prior.rows.filter(r=>r.series===row.series));
    assert.deepEqual(row.training.toSorted(),frozen.stageTraining.toSorted());
    assert(Math.abs(row.probability-frozen.probabilities.bracketOnly)<1e-14);
  }
  const rows=replay(observations,clocks);
  return {format:'bo5-archive-bracket-only-v1',registration:'2fd0a66',independent:false,deployable:false,penalty:4,
    sources,clocks,rows,all:summarize(rows),additional:summarize(rows.filter(r=>!r.original)),
    originalExtended:summarize(rows.filter(r=>r.original)),originalFrozen:prior.all.bracketOnly};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,out,...extra]=process.argv.slice(2);
  if(mode==='capture' && !out) await capture();
  else {
    assert(mode==='review' && out && !extra.length);
    const bytes=JSON.stringify(await run(),null,2)+'\n';
    await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
  }
}
