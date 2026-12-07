import {pathToFileURL} from 'node:url';
import {countStageFormats,reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';

const policy = {name:'ESL One Raleigh 2025',leagueId:'17795',edition:'9222',stages:[16408,16409,16410],
  timeZone:'America/New_York',catalogEntry:['ESL One','Raleigh 2025'],format:'bo3-raleigh-2025-schedule-review-v1',
  scheduleSha:'718f15ca98a3c0ac0e56da1fbfbd7649f8a3a0238f3317c7ad9017fbb743326c'};

export function stageFormats(schedule,event) {
  return countStageFormats(schedule,event,policy.stages,policy.timeZone);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reconcileCompleteSchedule(policy,process.argv.slice(2));
}
