import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';

const main = [17363,17364,17365];
const playIn = [17226,17227,17228];

export function selectMain(stages,schedule,leagueMaps,event) {
  const names = new Map([[17226,'Play-In Group A'],[17227,'Play-In Group B'],[17228,'Play-In Playoffs'],
    [17363,'Group A'],[17364,'Group B'],[17365,'Playoffs']]);
  assert.equal(stages.length,names.size);
  assert.equal(new Set(stages.map(s => s.id)).size,names.size);
  for (const stage of stages) assert(names.has(stage.id) && stage.name===names.get(stage.id),'Unknown stage');
  assert.equal(schedule.rows.length,schedule.total);
  assert.equal(new Set(schedule.rows.map(m => m.id)).size,schedule.total,'Duplicate provider meeting');
  for (const m of schedule.rows) assert(names.has(m.stage),'Meeting outside known stages');
  const rows=schedule.rows.filter(m => main.includes(m.stage));
  const excluded=schedule.rows.filter(m => playIn.includes(m.stage));
  const day = ms => new Date(ms).toISOString().slice(0,10);
  const playStart = day(Math.min(...excluded.map(m => Date.parse(m.beginAt))));
  const playEnd = day(Math.max(...excluded.map(m => Date.parse(m.endAt))));
  assert(playEnd<event.start,'Stage date ranges overlap');
  const maps = leagueMaps.filter(map => {
    const start=day(Number(map.start_time)*1000), end=day((Number(map.start_time)+map.duration)*1000);
    if (start>=event.start && end<=event.end) return true;
    assert(start>=playStart && end<=playEnd,'Native map outside both stages');
    return false;
  });
  const excludedStages=playIn.map(id => ({id,name:names.get(id),listed:schedule.rows.filter(m => m.stage===id).length}));
  return {maps,stages:stages.filter(s => main.includes(s.id)),meetings:{...schedule,total:rows.length,rows},excludedStages};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await reconcileCompleteSchedule({name:'FISSURE Universe: Episode 6',leagueId:'18433',edition:'9532',stages:main,
    timeZone:'UTC',catalogEntry:['FISSURE Universe','Episode 6 2025'],format:'bo3-universe6-schedule-review-v1',
    scheduleSha:'0b2dde956b26fb017863bffaacbeaf05d1d0b3733e3202571b8f027e0862a3f9',selectScope:selectMain},process.argv.slice(2));
}
