import {describe,expect,it} from 'vitest';
import {BracketPage,resolveBo5Final} from '../src/pandascore/bracket.js';

const before='2026-11-29T15:50:00Z',start='2026-11-29T16:00:00Z';
const team=(id:number)=>({type:'Team',opponent:{id}});
const edge=(id:number,type='winner')=>({match_id:id,type});
function fixture(){
  const upper={id:2,tournament_id:1,status:'finished',end_at:before,winner_id:9,winner_type:'Team',
    opponents:[team(9),team(8)],previous_matches:[]};
  const lower={...upper,id:3,winner_id:7,opponents:[team(8),team(7)],previous_matches:[edge(2,'loser')]};
  const target={id:4,tournament_id:1,status:'not_started',match_type:'best_of',number_of_games:5,scheduled_at:start,
    games:[{status:'not_started',position:1,begin_at:null}],end_at:null,opponents:[team(7),team(9)],previous_matches:[edge(3),edge(2)]};
  return {upper,lower,target};
}
const watch={matchId:'4',tournamentId:'1',scheduledAt:new Date(start),announcedIds:['7']};
function review(set:ReturnType<typeof fixture>,announcedIds=watch.announcedIds,at=before){
  return resolveBo5Final({...watch,announcedIds},BracketPage.parse(Object.values(set)),at);
}
describe('synthetic BO5 bracket',()=>{
  it('preserves native identities and both paths when the source lists the lower finalist first',()=>{
    expect(review(fixture())).toMatchObject({status:'ready',upperTeam:'9',lowerTeam:'7',upperMatch:'2',lowerMatch:'3'});
  });
  it('rejects changed announcements, winners outside their match and an impossible lower-final field',()=>{
    expect(review(fixture(),['99']).status).toBe('conflict');
    const f=fixture();f.lower.winner_id=44;
    expect(review(f).status).toBe('conflict');
    f.lower.winner_id=7;f.lower.opponents=[team(9),team(7)];
    expect(review(f).status).toBe('conflict');
  });
  it('requires both finished feeders and the lower final to follow the upper final',()=>{
    const f=fixture();f.lower.status='running';
    expect(review(f).status).toBe('waiting');
    f.lower.status='finished';f.lower.previous_matches=[edge(2)];
    expect(review(f).status).toBe('conflict');
  });
  it('holds on missing map-one status or postponed fixtures, and excludes the exact cutoff',()=>{
    const f=fixture();f.target.games[0]!.position=2;
    expect(review(f).status).toBe('waiting');
    f.target.games[0]!.position=1;f.target.status='postponed';
    expect(review(f).status).toBe('waiting');
    expect(review(fixture(),[],start).status).toBe('waiting');
  });
});
