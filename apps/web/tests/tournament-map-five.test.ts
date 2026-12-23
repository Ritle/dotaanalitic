import {expect,test} from 'vitest';
import type {TournamentMapAccount,TournamentMapOrganizations} from '@dota/contracts';
import {completeAssignments,mapAssignments,tournamentChoices,reviewTargetAvailable,recentMatches,type MapMember} from '../src/tournament-map-five';

const players=():TournamentMapAccount[]=>Array.from({length:5},(_,i)=>({
 accountId:String(301+i),name:'P'+i,persona:null,heroId:null
}));
const members=():MapMember[]=>players().map((p,i)=>({
 id:String(11+i),name:p.name,locked:false,current:null
}));

test('four matches expose the remaining gaps only for review, never as an assignment',()=>{
 const side=players(),team=members();
 side[4]!.name='Other';
 const review=()=>recentMatches({side:'dire',map:{sides:[{side:'dire',externalTeamId:'50',players:side}]},
  labels:[]} as Parameters<typeof recentMatches>[0],team);
 const result=review();
 expect(result.lastReview).toMatchObject({accountId:'305',name:'Other',member:{id:'15'}});
 expect(result.assignments).toEqual({301:'11',302:'12',303:'13',304:'14'});
 expect(completeAssignments(side,team,result.assignments)).toBe(false);
 expect(completeAssignments(side,team,{...result.assignments,305:'15'})).toBe(true);
 expect(team[4]!.current).toBeNull();
 const card={id:'305',name:'Other',teamId:null,teamName:null};
 team[0]!.candidates=[card];
 expect(review().lastReview).toBeNull();
 team[0]!.candidates=[];
 for(const change of [{locked:true},{conflict:true},{current:{...card,id:'999'}},{id:'12'}]){
  team[4]={...members()[4]!,...change};
  expect(review().lastReview).toBeNull();
 }
 team[4]=members()[4]!;
 team.push({...team[4]!,id:'16',optional:true});
 expect(review().lastReview).toBeNull();
 team.pop();
 side[4]!.accountId='301';
 expect(review().lastReview).toBeNull();
 side.pop();
 expect(review().lastReview).toBeNull();
});
test('STRATZ suggests a matching team and exact name only, showing similar names separately',()=>{
 const side=players().map(p=>({...p,name:null}));
 const review=(name:string,profileTeamId:string|null)=>recentMatches({
  side:'dire',map:{sides:[{side:'dire',externalTeamId:'50',players:side}]},
  labels:[{accountId:'301',source:'stratz',profileTeamId,name,observedAt:'2026-12-22T00:00:00.000Z'}]
 } as Parameters<typeof recentMatches>[0],members());
 expect(review('P0','50').assignments).toEqual({301:'11'});
 for(const result of [review('P0_','50'),review('P0','51'),review('P0',null)]){
  expect(result.assignments).toEqual({});
  expect(result.matches).toMatchObject([{conflict:true}]);
 }
});
test('two dated maps may support an exact STRATZ spelling despite another profile team, never a near match',()=>{
 const review=(name:string,teamId:string)=>recentMatches({
  side:'dire',map:{sides:[{side:'dire',externalTeamId:'50',players:players().map(p=>({...p,name:null}))}]},
  labels:[{accountId:'301',source:'stratz',profileTeamId:'51',name,observedAt:'2026-12-22T00:00:00.000Z',
   priorAppearance:{teamId,mapId:'99',startedAt:'2026-12-16T00:00:00.000Z',observedAt:'2026-12-17T00:00:00.000Z'}}]
 } as Parameters<typeof recentMatches>[0],members());
 expect(review('P0','50').assignments).toEqual({301:'11'});
 expect(review('P0_','50').assignments).toEqual({});
 expect(review('P0','52').assignments).toEqual({});
});
test('a reviewed alias targets one provider ID and cannot replace a choice or decide a competing match',()=>{
 const side=players().map(p=>({...p,name:null}));
 const team=members();
 const alias={accountId:'301',source:'professional_alias' as const,name:'P0',observedAt:'2026-12-22T00:00:00.000Z',
  priorAppearance:{teamId:'50',mapId:'90',startedAt:'2026-12-18T00:00:00.000Z',observedAt:'2026-12-20T00:00:00.000Z'},
  aliasProof:{providerPlayerId:'11',professionalName:'Other',source:'https://cyberscore.live/en/players/mock/',directorySha256:'a'.repeat(64)}};
 expect(mapAssignments(side,team,{},[alias])).toEqual({301:'11'});
 for(const change of [{id:'99'},{name:'Different'},{locked:true},{conflict:true}]){
  expect(mapAssignments(side,[{...team[0]!,...change}],{},[alias])).toEqual({});
 }
 expect(mapAssignments(side,team,{},[alias,{accountId:'302',name:'P0',source:'local',observedAt:alias.observedAt}])).toEqual({});
});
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

test('recent aliases are exact, scoped to a Steam32 and never move a locked account',()=>{
 const side=players().map(p=>({...p,name:null})),team=members();
 const alias=(accountId:string,name:string)=>({accountId,name,source:'local' as const,observedAt:'2026-12-22T11:00:00.000Z'});
 const hints=[alias('301',' Ｐ０ '),alias('302','P1'),alias('303','P1'),alias('305','P4-extra'),alias('999','P3')];
 expect(mapAssignments(side,team,{},hints)).toEqual({301:'11'});
 team[0]={...team[0]!,locked:true,current:{id:'304',name:'other',teamId:null,teamName:null}};
 expect(mapAssignments(side,team,{},hints)).toEqual({304:'11'});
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

test('only exact candidate names or aliases on this side give one-to-one hints',()=>{
 const side=players().map(p=>({...p,name:null})),team=members();
 const card=(id:string,name:string)=>({id,name,teamId:null,teamName:null});
 team[0]!.candidates=[card('999','P0'),{...card('301','Old'),aliases:[' p0 ']}];
 team[1]!.candidates=[card('302','P1'),card('303','P1')];
 team[2]!.candidates=[card('303','P2')];
 team[3]!.candidates=[card('304','P3 Extra')];
 const profiles={304:card('304','p3'),305:card('305','P3')};
 expect(mapAssignments(side,team,profiles)).toEqual({301:'11'});
 expect(mapAssignments(side,team,{304:profiles[304]})).toEqual({301:'11',304:'14'});
 team[0]!.conflict=true;
 expect(mapAssignments(side,team,{304:card('999','p3'),305:{...card('305','P4'),discovery:true}})).toEqual({});
});

test('profile hints cannot replace a choice or turn duplicate account claims into a match',()=>{
 const side=players(),team=members();
 team[0]!.current={id:'999',name:'P0',teamId:null,teamName:null};
 expect(mapAssignments(side,team)[301]).toBeUndefined();
 team[0]!.current.id='301';
 team[1]!.current=team[0]!.current;
 expect(mapAssignments(side,team)).toEqual({303:'13',304:'14',305:'15'});
});

test('confirmed accounts of substitutes can sit out, but cannot be reassigned to another player',()=>{
 const side=players(),team=members().map(m=>({...m,optional:true}));
 team.push({id:'16',name:'Reserve',locked:true,optional:true,current:{id:'306',name:'other',teamId:null,teamName:null}});
 const five=mapAssignments(side,team);
 expect(completeAssignments(side,team,five)).toBe(true);
 team[5]!.optional=false;
 expect(completeAssignments(side,team,five)).toBe(false);
 team[5]!.optional=true;
 side[4]!.accountId='306';
 expect(completeAssignments(side,team,{...five,306:'15'})).toBe(false);
 expect(completeAssignments(side,team,mapAssignments(side,team))).toBe(true);
 expect(completeAssignments(side,team,{...five,306:'99'})).toBe(false);
});

test('a short list of required participants is preserved when matching seven entrants',()=>{
 const side=players(),team=members();
 team.push({id:'16',name:'Alternative',current:null,optional:true,locked:false},
  {id:'17',name:'P4',current:null,optional:true,locked:false});
 team[4]!.optional=true;
 const partial=mapAssignments(side,team);
 expect(partial[305]).toBeUndefined();
 expect(completeAssignments(side,team,partial)).toBe(false);
 expect(completeAssignments(side,team,{...partial,305:'17'})).toBe(true);
 expect(completeAssignments(side,team,{...partial,304:'16',305:'17'})).toBe(false);
 expect(completeAssignments(side,team,{...partial,305:'14'})).toBe(false);
});

test('four hints never imply the fifth and the final draft needs five distinct members',()=>{
 const side=players(),team=members();
 side[4]!.name='different';
 const hints=mapAssignments(side,team);
 expect(hints).toEqual({301:'11',302:'12',303:'13',304:'14'});
 for(const id of ['', '11', '99'])expect(completeAssignments(side,team,{...hints,305:id})).toBe(false);
 expect(completeAssignments(side,team,{...hints,305:'15'})).toBe(true);
});

test('a candidate shortcut checks the current league, map, team, side and account before opening',()=>{
 const checkedAt='2026-01-03T00:00:00.000Z',startedAt='2026-01-01T00:00:00.000Z';
 const source={provider:'opendota' as const,fetchedAt:checkedAt,payloadSha256:'c'.repeat(64)};
 const maps:TournamentMapOrganizations[]=[{mapId:'5002',source,startedAt,status:'ready',sides:[
  {side:'radiant',externalTeamId:'51',name:'Team',players:players()},
  {side:'dire',externalTeamId:'52',name:'Other'}]}];
 const list={tournamentId:'71',leagueId:'77',leagueName:'Example',checkedAt,maps};
 const target={accountId:'301',leagueId:'77',teamId:'51',name:'Team',side:'radiant' as const,
  provider:'opendota' as const,mapId:'5002',startedAt,maps:3};
 expect(reviewTargetAvailable(list,target)).toBe(true);
 for(const change of [{leagueId:'88'},{teamId:'52'},{name:'Other'},{side:'dire' as const},
   {mapId:'5001'},{accountId:'399'},{provider:'valve' as const},{startedAt:checkedAt}])
  expect(reviewTargetAvailable(list,{...target,...change})).toBe(false);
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
