import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { id, sha } from './exposure-ledger-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const sourcePath = prefix+'blast-ix-native-map-sources.json';
const sourceHash = 'ee6512484b5a8e8ab2864f8b46abcd8f2fe4aa310680e9c12546a90f1fc3de6b';
const planPath = 'tools/research/bo3-direct-esl-registration-plan-r5.json';
const planHash = 'b94f508231a5e469334504a83b572e7818c58789066f7d8d9a31387d4be53069';
const priorPath = prefix+'blast-nov20-results.json';
const priorHash = '0372cce9fa4780e325851ee0a985c9fae2a6cace981729707dfb9cba67f5b762';
const schedulePath = prefix+'blast-ix-stage-membership-audit.json';
const scheduleHash = '3a1107026b6823cd1754a388da251f3e99fac18c827b2f2bc85177e1a15baa19';
const output = prefix+'blast-ix-native-map-review.json';
const ledgerPath = prefix+'series-exposure-review-r9.json';
const nextPlanPath = 'tools/research/bo3-direct-esl-registration-plan-r6.json';
const json = x=>JSON.stringify(x,null,2)+'\n';
const sorted = x=>[...x].sort();
const key = (provider,value)=>JSON.stringify([provider,id(value)]);
const utcDay = '2026-11-20';

export function reconcileDay({sources,cards},schedule,previous) {
  const native = sources.od.rows, meetings = sources.panda.rows;
  const usedMaps = new Set(), usedGames = new Set(), usedSeries = new Set();
  const teamLinks = new Map(), inverseLinks = new Map();
  assert.equal(new Set(native.map(m=>id(m.match_id))).size,native.length);
  assert.equal(new Set(meetings.map(m=>id(m.id))).size,meetings.length);
  assert.deepEqual(sorted(cards.map(c=>c.meeting)),sorted(previous.completed.map(m=>m.id)));
  for (const r of native) {
    assert.equal(r.total,native.length);
    assert.equal(r.leagueid,'20208'); assert.equal(r.league,'BLAST SLAM IX');
    assert(new Date(r.start_time*1000).toISOString().startsWith(utcDay));
    assert.equal(typeof r.radiant_win,'boolean');
  }
  const links = meetings.map(m=>{
    assert(m.edition==='11187' && m.league==='5319' && m.bestOf===3 && m.status==='finished' && m.forfeit===false);
    const scheduled = schedule.edition.rows.filter(row=>row.matchId===m.id);
    assert.equal(scheduled.length,1);
    const [entry] = scheduled;
    assert(entry.stageId===m.stage && entry.editionId===m.edition && entry.bestOf===m.bestOf);
    assert.deepEqual(sorted(entry.teamIds),sorted(m.teams.map(t=>id(t.id))));
    assert.equal(new Set(m.teams.map(t=>t.name)).size,2);
    const names = sorted(m.teams.map(t=>t.name));
    const maps = native.filter(r=>names.includes(r.radiant) && names.includes(r.dire) && r.radiant!==r.dire)
      .sort((a,b)=>a.start_time-b.start_time);
    const games = [...m.games].sort((a,b)=>a.position-b.position);
    assert([2,3].includes(games.length));
    assert.equal(maps.length,games.length,'incomplete or ambiguous team pair within day');
    const card = cards.find(c=>c.meeting===m.id);
    if (card) assert.deepEqual(maps.map(r=>r.match_id),card.gameIds,'numbered match card');
    const previousResult = previous.completed.find(r=>r.id===m.id);
    if (previousResult) {
      assert.equal(previousResult.winner,m.winner);
      assert.deepEqual(previousResult.maps.map(g=>[g.position,String(g.winner)]),games.map(g=>[g.position,g.winner]));
    }
    const series = new Set();
    const detail = maps.map((r,i)=>{
      const g = games[i];
      assert(g.parent===m.id && g.position===i+1 && g.status==='finished' && g.finished===true && g.forfeit===false);
      assert(!usedMaps.has(r.match_id) && !usedGames.has(id(g.id)),'map or game reused');
      usedMaps.add(r.match_id); usedGames.add(g.id);
      assert(r.duration>0 && r.duration===g.duration,'map duration mismatch');
      // Providers timestamp different moments of game start. Retain both clocks.
      const offset = Date.parse(g.beginAt)/1000-r.start_time;
      assert(Math.abs(offset)<=600,'map timing disagrees');
      for (const side of ['radiant','dire']) {
        const panda = m.teams.find(t=>t.name===r[side]).id, od = id(r[side+'_team_id']);
        if (teamLinks.has(panda)) assert.equal(teamLinks.get(panda),od);
        if (inverseLinks.has(od)) assert.equal(inverseLinks.get(od),panda);
        teamLinks.set(panda,od); inverseLinks.set(od,panda);
      }
      assert.equal(teamLinks.get(g.winner),r.radiant_win?r.radiant_team_id:r.dire_team_id,'winner mismatch');
      if (r.series_id!==null) {assert.equal(r.series_type,1);series.add(id(r.series_id));}
      else assert(card,'missing native series requires numbered match card');
      return {position:g.position,nativeMapId:r.match_id,pandaGameId:g.id,directSeriesId:r.series_id,
        durationSeconds:r.duration,providerStartOffsetSeconds:offset};
    });
    assert.equal(series.size,1,'ambiguous or missing native series');
    const [openDotaSeriesId] = series;
    assert(!usedSeries.has(openDotaSeriesId),'series reused across meetings');
    usedSeries.add(openDotaSeriesId);
    assert.deepEqual(sorted(m.results.map(r=>r.team)),sorted(m.teams.map(t=>t.id)));
    for (const r of m.results) assert.equal(r.wins,games.filter(g=>g.winner===r.team).length);
    assert.equal(m.results.find(r=>r.team===m.winner)?.wins,2);
    return {meeting:m.id,teams:m.teams.map(t=>t.name),openDotaSeriesId,card:card?.url??null,maps:detail};
  });
  assert.equal(usedMaps.size,native.length,'unaccounted source map');
  assert(cards.every(c=>links.some(l=>l.meeting===c.meeting)));
  return links;
}

export async function replay(capturedAt) {
  const inputs = await pinned(sourcePath,sourceHash);
  const schedule = await pinned(schedulePath,scheduleHash), previous = await pinned(priorPath,priorHash);
  const plan = await pinned(planPath,planHash), inventory = plan.exposure.inventory;
  const parent = await pinned(inventory.path,inventory.sha256);
  for (const s of Object.values(inputs.sources)) assert(Date.parse(s.fetchedAt)<=Date.parse(capturedAt));
  assert(Date.parse(parent.capturedAt)<=Date.parse(capturedAt));
  const links = reconcileDay(inputs,schedule,previous);
  const maps = new Set(parent.mapIds), series = new Set(parent.seriesKeys);
  const added = {maps:0,openDotaSeries:0,pandaScoreSeries:0};
  for (const l of links) {
    for (const m of l.maps) if (!maps.has(m.nativeMapId)) {maps.add(m.nativeMapId);added.maps++;}
    for (const [k,field] of [[key('pandascore',l.meeting),'pandaScoreSeries'],[key('opendota',l.openDotaSeriesId),'openDotaSeries']]) {
      if (!series.has(k)) {series.add(k);added[field]++;}
    }
  }
  const report = {format:'blast-ix-native-map-review-v1',capturedAt,sources:{[sourcePath]:sourceHash,
    [priorPath]:priorHash,[schedulePath]:scheduleHash,[inventory.path]:inventory.sha256},links,added,registrationAllowed:false};
  const ledger = {format:parent.format,capturedAt,completeGlobalInventory:false,registrationAllowed:false,
    sources:{[inventory.path]:inventory.sha256,[output]:sha(json(report))},added,
    summary:{maps:maps.size,openDotaSeries:parent.summary.openDotaSeries+added.openDotaSeries,
      pandaScoreSeries:parent.summary.pandaScoreSeries+added.pandaScoreSeries},mapIds:sorted(maps),seriesKeys:sorted(series)};
  const nextPlan = {...plan,preparedAt:capturedAt,exposure:{...plan.exposure,inventory:{path:ledgerPath,sha256:sha(json(ledger))}}};
  return {report,ledger,nextPlan};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','verify'].includes(mode));
  let capturedAt;
  try {capturedAt=JSON.parse(await readFile(output)).capturedAt;}
  catch(e){if(mode!=='capture' || e.code!=='ENOENT') throw e;capturedAt=new Date().toISOString();}
  const {report,ledger,nextPlan} = await replay(capturedAt);
  for (const [path,data] of [[output,report],[ledgerPath,ledger],[nextPlanPath,nextPlan]]) {
    const bytes = json(data);
    if (mode==='capture') {
      try {await saveOnce(path,bytes);}
      catch(e){if(e.code!=='EEXIST') throw e;}
    }
    assert.equal(sha(await readFile(path)),sha(bytes),path);
  }
  console.log(ledger.added,ledger.summary);
}
