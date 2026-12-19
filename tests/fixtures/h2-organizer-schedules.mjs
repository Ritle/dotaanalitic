import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {jointRehearsalFixture} from './h2-joint-registration.mjs';

export function organizerScheduleFixture(formats) {
  const {watch,organizers} = jointRehearsalFixture(formats);
  const documents = {};
  watch.dl31EditionCrosschecked = '22';
  organizers.forEach(({key,observedAt},i) => {
    const editionId = i ? '22' : '11', stageId = i ? '122' : '111';
    const provider = watch.reviews[i];
    provider.stages = [{id:stageId,editionId,leagueId:i ? '4125' : '88'}];
    for (const slot of provider.slots) Object.assign(slot,{stageId,editionId,teamIds:['1','2']});
    const stages = [{id:stageId,role:'main_group_stage'}];
    if (i) {
      provider.slots.at(-1).stageId='123';
      provider.stages.push({id:'123',editionId,leagueId:'4125'});
      stages.push({id:'123',role:'main_playoffs'});
    }
    const fixtures = provider.slots.map(({matchId,scheduledAt,stageId,bestOf,teamIds}) =>
      ({slot:'S'+matchId,stageId,scheduledAt,bestOf,teamIds:[...teamIds].reverse()}));
    const bytes = Buffer.from('synthetic '+key);
    documents[key] = {bytes,review:{key,observedAt,editionId,stages,fixtures,sourceSha256:sha(bytes),tier1Reviewed:true,
      publication:'complete_main_event',url:i ? 'https://pro.eslgaming.com/test' : 'https://fissure.pro/test'}};
  });
  return {watch,documents};
}
