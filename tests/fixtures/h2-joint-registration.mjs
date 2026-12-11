export const recordedAt = '2027-01-08T06:00:00.000Z';
export function jointRehearsalFixture() {
  const observedAt = '2027-01-07T21:00:00.000Z';
  const organizers = ['fissure-2027-january','dreamleague-31'].map((key,i) => ({
    key,tier:1,stage:'main_event',complete:true,observedAt,
    slots:Array.from({length:i ? 12 : 13},(_,n) => ({
      matchId:String(1000+i*100+n),bestOf:3,scheduledAt:new Date(Date.UTC(2027,0,i ? 20 : 9,12+n)).toISOString(),
    })),
  }));
  const reviews = organizers.map(event => ({key:event.key,registrationAllowed:false,verifiedFirstStart:null,
    status:'provider_schedule_pending_official_crosscheck',slots:event.slots.map(slot => ({...slot,status:'not_started'}))}));
  return {syntheticOnly:true,organizers,watch:{format:'h2-future-watch-v1',checkedAt:observedAt,
    scope:'stage_catalogue_and_not_started_fixtures_only',reviews,
    targetOutcomesRequested:false,registrationPerformed:false,scoringPerformed:false}};
}
