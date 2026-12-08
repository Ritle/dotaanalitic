import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';

const inputs={
  'yr24-seven-input.json':'9cd4104d7ba2bf8e237484e4d946619fbaf8ac5d9323c790974ea11137a153ad',
  's3-09-pc2-2024-calendar-r1.json':'529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d'
};
const captureSha256='bc5e48800385d63644d64ce3bc3c7274786b55d1c062f5e3df6f9c381247c703';

// For exposure review only. Preserve conflicting native format codes.
export function verifyMapSlots(fixture, schedule, maps) {
  const games=fixture.games.filter(g=>g.status==='finished').sort((a,b)=>a.position-b.position);
  assert(fixture.format===3 && fixture.status==='finished' && fixture.forfeit===false);
  assert([2,3].includes(maps.length) && games.length===maps.length);
  assert.equal(new Set(maps.map(m=>m.match_id)).size,maps.length);
  for (const [i,map] of maps.entries()) {
    const start=map.start_time*1000, end=start+map.duration*1000;
    assert(Number.isSafeInteger(start) && start>0 && Number.isSafeInteger(map.duration) && map.duration>0);
    if(i>0) assert(maps[i-1].start_time+maps[i-1].duration<=map.start_time);
    const slots=schedule.flatMap(f=>f.games.filter(g=>g.status==='finished' &&
      start<Date.parse(g.endAt) && end>Date.parse(g.beginAt)).map(g=>[f.id,g.position]));
    assert.deepEqual(slots,[[fixture.id,i+1]],'Ambiguous time or wrong map order');
    assert(games[i].forfeit===false && games[i].position===i+1);
    assert(games[i].nativeId===null || String(games[i].nativeId)===String(map.match_id));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,archive,...rest]=process.argv.slice(2);
  assert(output && !rest.length);
  const [history,calendar,ledger]=await Promise.all(Object.entries(inputs).map(([file,digest])=>pinned('.tools/'+file,digest)));
  const evidence=archive?JSON.parse(await readFile(archive)).evidence:await pinned('.tools/dl24-metadata-r1.json',captureSha256);
  assert.equal(sha(JSON.stringify(evidence)+'\n'),captureSha256);
  const edition='8089',leagueId='17272';
  const source=history.editions.find(s=>s.edition===edition && s.leagueId===leagueId);
  const old=calendar.editions.find(s=>s.edition===edition && s.leagueId===leagueId);
  const maps=history.openDota.rows.filter(r=>String(r.leagueid)===leagueId);
  const stages=source.catalogue.stages;
  const original=reviewEdition({...source,stages:{total:stages.length,rows:stages}},
    {leagueId,edition,stages:stages.map(s=>s.id)},maps,{leagueId,candidateSeriesIds:[]},ledger.inventory);
  assert.deepEqual(original.meetings,old.meetings);
  const pending=old.meetings.filter(m=>m.status==='time_unresolved');
  assert.deepEqual(evidence.panda.data.map(f=>String(f.id)).sort(),pending.map(m=>m.meetingId).sort());
  const details=evidence.maps.map(m=>m.data);
  const results=evidence.panda.data.map(f=>{
    const fixture=source.meetings.rows.find(m=>m.id===f.id);
    assert(String(f.edition)===edition && f.stage===fixture.stage && f.format===fixture.format);
    // PandaScore's "Team Waska" appears as "Waska" on native maps of this edition.
    const names=f.opponents.map(t=>(t.id==='135397' && t.name==='Team Waska'?'Waska':t.name).toLowerCase()).sort();
    const played=details.filter(m=>m.teamNames.map(n=>n.toLowerCase()).sort().join('|')===names.join('|'))
      .sort((a,b)=>a.start_time-b.start_time);
    verifyMapSlots(fixture,source.meetings.rows,played);
    const seriesId=String(played[0].series_id), mapIds=played.map(m=>String(m.match_id));
    const group=evidence.valve.data.find(s=>s.id===seriesId);
    const node=source.valve.grid.nodes.find(n=>n.seriesId===seriesId && n.type===2 && n.started && n.completed);
    assert.deepEqual(mapIds,node.maps);
    assert.deepEqual(mapIds,group.maps);
    assert(source.valve.grid.infos.some(s=>s.seriesId===seriesId && s.type===group.type &&
      s.maps.length===mapIds.length && s.maps.every((id,i)=>id===mapIds[i])));
    assert.deepEqual(maps.filter(r=>r.series_id===seriesId).map(r=>r.match_id).sort(),mapIds.toSorted());
    for (const m of played) {
      assert.equal(String(m.series_id),seriesId);
      assert.equal(String(m.leagueid),leagueId);
      assert.deepEqual([m.radiant_team_id,m.dire_team_id].map(String).sort(),group.teams);
      const saved=maps.find(r=>r.match_id===String(m.match_id));
      assert.equal(Number(saved.start_time),m.start_time);
      assert.equal(saved.duration,m.duration);
      assert.equal(saved.series_type,m.series_type);
      assert(ledger.inventory.mapIds.includes(saved.match_id));
    }
    return {meetingId:String(f.id),opponents:f.opponents,seriesId,mapIds,ledgerMapHits:mapIds,
      nodeId:node.nodeId,nodeType:node.type,valveSeriesType:group.type,mapSeriesTypes:played.map(m=>m.series_type)};
  });
  assert.equal(new Set(results.map(r=>r.seriesId)).size,results.length);
  assert.deepEqual(results.flatMap(r=>r.mapIds).sort(),details.map(m=>String(m.match_id)).sort());
  const exposed=original.counts.previously_seen+results.length;
  assert.equal(exposed,original.finishedBo3);
  const report={format:'bo3-dreamleague24-reconciliation-v1',edition,leagueId,inputs,captureSha256,evidence,results,exposed,
    registryRevisionCount:ledger.revisions.length,registryVerifiedAt:'2026-12-08T06:31:03.781Z',independentlyAdmitted:0,registrationPerformed:false};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(exposed,results.map(r=>[r.meetingId,r.seriesId,r.mapIds]));
}
