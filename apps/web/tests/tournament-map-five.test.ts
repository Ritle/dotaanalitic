import {expect,test} from 'vitest';
import type {TournamentMapAccount,TournamentMapOrganizations} from '@dota/contracts';
import {completeAssignments,mapAssignments,tournamentChoices,type MapMember} from '../src/tournament-map-five';

const players=():TournamentMapAccount[]=>Array.from({length:5},(_,i)=>({
 accountId:String(301+i),name:'P'+i,persona:null,heroId:null
}));
const members=():MapMember[]=>players().map((p,i)=>({
 id:String(11+i),name:p.name,locked:false,current:null
}));

test('a known account wins over an alias and a locked account cannot be moved',()=>{
 const side=players(),team=members();
 team[0]={...team[0]!,locked:true,current:{id:'301',name:'other',teamId:null,teamName:null}};
 side[0]!.name='P1';
 side[1]!.name=null;
 side[1]!.persona='  p1 ';
 const draft=mapAssignments(side,team);
 expect(draft).toEqual({301:'11',302:'12',303:'13',304:'14',305:'15'});
 expect(completeAssignments(side,team,draft)).toBe(true);
 expect(completeAssignments(side,team,{...draft,301:'12',302:'11'})).toBe(false);
 side[0]!.accountId='306';
 expect(completeAssignments(side,team,{...draft,306:'11'})).toBe(false);
});

test('duplicate labels on either side and conflicting aliases stay unresolved',()=>{
 const side=players(),team=members();
 side[0]!.name='P1';
 expect(mapAssignments(side,team)).toEqual({303:'13',304:'14',305:'15'});
 side[0]!.name='P0';
 side[0]!.persona='P1';
 expect(mapAssignments(side,team)).toEqual({303:'13',304:'14',305:'15'});
 team[1]!.name='P0';
 expect(mapAssignments(players(),team)).toEqual({303:'13',304:'14',305:'15'});
});

test('four hints never imply the fifth and the final draft needs five distinct members',()=>{
 const side=players(),team=members();
 side[4]!.name='different';
 const hints=mapAssignments(side,team);
 expect(hints).toEqual({301:'11',302:'12',303:'13',304:'14'});
 for(const id of ['', '11', '99'])expect(completeAssignments(side,team,{...hints,305:id})).toBe(false);
 expect(completeAssignments(side,team,{...hints,305:'15'})).toBe(true);
});

test('switching sides or slots preserves a five, but a second team with the same label prevents a guess',()=>{
 const checkedAt='2026-01-03T00:00:00.000Z';
 const source={provider:'opendota' as const,fetchedAt:checkedAt,payloadSha256:'c'.repeat(64)};
 const header={source,startedAt:'2026-01-01T00:00:00.000Z',status:'ready' as const};
 const team={externalTeamId:'51',name:'Test_team'};
 const other={externalTeamId:'52',name:'Opponent'};
 const maps:TournamentMapOrganizations[]=[
  {...header,mapId:'5002',sides:[{side:'radiant',...team,players:players()},{side:'dire',...other}]},
  {...header,mapId:'5001',sides:[{side:'radiant',...other},{side:'dire',...team,players:players().reverse()}]}
 ];
 const list={tournamentId:'71',leagueId:'77',leagueName:'Example',checkedAt,maps};
 const hint=tournamentChoices(list,'test team');
 expect(hint.suggested).toBe('51');
 expect(hint.teams[0]?.fives.size).toBe(1);
 expect(hint.choices.map(o=>o.side)).toEqual(['radiant','dire']);
 maps.push({...header,mapId:'5000',sides:[{side:'radiant',...team,externalTeamId:'53',players:players()},{side:'dire',...other}]});
 expect(tournamentChoices(list,'Test Team').suggested).toBe('');
 expect(tournamentChoices(list,'Test Club').suggested).toBe('');
});
