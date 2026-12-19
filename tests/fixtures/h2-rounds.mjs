import {registrationDigest} from '../../tools/research/conditional-registration.mjs';

export const freezeAt = '2027-01-08T10:00:00.000Z';
const hour = (day,h) => new Date(Date.UTC(2027,0,day,h)).toISOString();

// Invented stages and dates for a closed rehearsal, never an organizer's announcement.
export function roundFixture() {
  const empty = () => ({mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]});
  const editions = ['fissure-2027-january','dreamleague-31'].map((key,i) => ({
    key,editionId:String(11+i),observedAt:hour(8,9),structureSha256:registrationDigest(['synthetic',key]),
    complete:true,tier1Reviewed:true,
    rounds:[4,4,4,2,1].map((series,n)=>{
      const day=(i ? 20 : 9)+n;
      return {round:n+1,kind:n<3?'swiss':n===3?'playoffs':'final',series,
        stageId:String(100+i*10+(n<3?1:2)),bestOf:n===4?5:3,from:hour(day,12),until:hour(day,22)};
    }),
  }));
  return {syntheticOnly:true,editions,exclusions:{pc1:empty(),pc2:empty(),shared:empty()}};
}

export function publication(edition,round) {
  const {editionId,rounds}=roundFixture().editions[edition];
  const {stageId,from,series,bestOf}=rounds[round-1];
  const at=h=>new Date(Date.parse(from)+h*3600000).toISOString();
  const meetings=Array.from({length:series},(_,i)=>({
    editionId,stageId,bestOf,matchId:String(1000+edition*100+round*10+i),scheduledAt:at(Math.floor(i/2)*3),
  }));
  const slots=meetings.map(({matchId,scheduledAt},i)=>({position:i+1,meetingId:matchId,scheduledAt}));
  return {syntheticOnly:true,editionId,stageId,round,bestOf,observedAt:at(-2),slots,meetings};
}
