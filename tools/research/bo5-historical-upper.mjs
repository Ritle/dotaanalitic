import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  registry:['.tools/bo5-seven-registry.json','bee93f94c5d5568b840a8ac8f77b7a6e92f00b9f353fda9cd09404681c25b33a'],
  timing:['.tools/s3-09-bo5-historical-rest.json','1167d0365f88f13cc6566a6c3d753a3a611e739055ba9437a6ada7b943ee81ee'],
  previous:['.tools/s3-09-bo5-expanded-brackets.json','4f8dcff38ba47f641f39850946eeef07cfecd75b5f1318b63b8ec264aa7a3112'],
  archive:['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  calendar:['.tools/s3-09-bo3-2020-calendar-input.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47'],
  corpus:['docs/evidence/s3-01-corpus-analysis.json','033a5fa967b452e71e1d351c311940ec6bad0233189480b073ff9d82bce0fd0f']
};

export function scoreRound(info, maps, league, needed) {
  assert.equal(info.type,needed-1);
  const seriesMaps=maps.filter(m=>m.facts.providerSeriesId===info.seriesId);
  seriesMaps.sort((a,b)=>Date.parse(a.facts.startedAt)-Date.parse(b.facts.startedAt));
  assert.deepEqual(seriesMaps.map(m=>m.matchId),info.maps);
  assert.equal(new Set(info.maps).size,info.maps.length);
  const wins=new Map();
  let winner=null, lastStart=0;
  for(const map of seriesMaps) {
    const f=map.facts, start=Date.parse(f.startedAt);
    assert(start>lastStart && winner===null);
    lastStart=start;
    assert(f.sourcePro===true && f.completed===true && f.leagueId===league && typeof f.radiantWon==='boolean');
    assert(map.conflictFields.length===0 && ['train','calibration'].includes(map.discoverySplit));
    const teams=[f.radiantTeamId,f.direTeamId];
    assert(teams.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id)) && teams[0]!==teams[1]);
    if(!wins.size) teams.forEach(id=>wins.set(id,0));
    assert(teams.every(id=>wins.has(id)));
    const id=f.radiantWon?teams[0]:teams[1];
    wins.set(id,wins.get(id)+1);
    if(wins.get(id)===needed) winner=id;
  }
  assert(winner,'incomplete series');
  return {series:info.seriesId,maps:info.maps,wins:Object.fromEntries(wins),winner};
}

async function run(){
  const [registry,timing,previous,archive]=await Promise.all(['registry','timing','previous','archive'].map(k=>pinned(...inputs[k])));
  const used=new Set([...previous.rows,...previous.recovered].map(r=>r.series));
  const targets=timing.rows.filter(r=>r.status==='verified' && !used.has(r.series));
  assert.equal(new Set(targets.map(t=>t.series)).size,7);
  assert.equal(targets.length,7);
  const inventory=registry.inventory;
  const rows=targets.map(t=>{
    const matches=archive.meetings.filter(m=>m.openDotaSeriesId===t.series);
    assert.equal(matches.length,1);
    const [m]=matches, rounds=[t.series,t.upper.series,t.lower.series];
    const known=rounds.map(id=>inventory.openDotaSeriesIds.includes(id));
    const matched=m.mapIds.filter(id=>inventory.mapIds.includes(id)).length;
    const review=m.priorPlacementReview;
    const candidate=known.every(Boolean) && matched===m.mapIds.length && matched>0;
    return {edition:t.edition,league:t.league,series:t.series,pandaScore:m.id,rounds,registeredSeries:known,
      registeredMeeting:inventory.pandaScoreMeetingIds.includes(m.id),registeredMaps:matched,finalMaps:m.mapIds,
      priorPlacementReview:review,status:candidate?'check_development_corpus':review?'placement_review':'reserved'};
  });
  const candidates=rows.filter(r=>r.status==='check_development_corpus');
  assert.deepEqual(candidates.map(r=>r.series),['478335']);
  const [row]=candidates, calendar=await pinned(...inputs.calendar);
  const infos=calendar.editions.find(e=>String(e.leagueId)===row.league).native.grid.infos;
  const rounds=row.rounds.map(id=>{
    const unique=infos.filter(i=>i.seriesId===id);
    assert.equal(unique.length,1);
    const [info]=unique;
    assert(info.maps.length && info.maps.every(m=>inventory.mapIds.includes(m)));
    return info;
  });
  assert.deepEqual(rounds[0].maps,row.finalMaps);
  const corpus=await pinned(...inputs.corpus);
  const [final,upper,lower]=rounds.map((info,index)=>scoreRound(info,corpus.maps,row.league,index===0?3:2));
  assert.deepEqual([upper.winner,lower.winner].sort(),Object.keys(final.wins).sort());
  assert(Object.keys(upper.wins).some(team=>team!==upper.winner && team in lower.wins));
  row.status='development_scored';
  row.results={final,upper,lower,upperWon:final.winner===upper.winner};
  return {format:'bo5-seven-historical-upper-v1',inputs,registryObservedAt:registry.observedAt,registryRevisions:registry.revisions,
    rows,scored:candidates.length,upperWins:Number(row.results.upperWon)};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
