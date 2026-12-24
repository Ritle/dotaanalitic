import {expect,test} from 'vitest';
import {TournamentMapListSchema} from '@dota/contracts';
import {playerIdDirectory,playerIdSource} from '../src/modules/upcoming/liquipedia-player-ids';
import {recentHistory,recentFive,addProfessionalAliases} from '../src/modules/upcoming/recent-fives';
import {recentMatches,completeAssignments,type MapMember} from '../../web/src/tournament-map-five';

// Synthetic source-to-form boundary. No saved choices, network or real player identities.
const now='2026-12-24T12:00:00.000Z';
function fixture(replacement=false){
 const registration=Array.from({length:5},(_,i)=>({providerPlayerId:String(700+i),name:'Synthetic Player '+i}));
 const alias={...registration[4]!,professionalName:'Synthetic Alternate',accountId:'2004',
  source:'https://cyberscore.live/en/players/synthetic-alternate/',checkedAt:now};
 const directory=playerIdDirectory({source:playerIdSource,license:'CC-BY-SA-3.0',checkedAt:now,
  players:[{name:alias.professionalName,accountId:alias.accountId}]},now);
 const list=TournamentMapListSchema.parse({tournamentId:'500',leagueId:'501',leagueName:'Synthetic',checkedAt:now,
  maps:[1,2].map(n=>({status:'ready',mapId:String(800+n),startedAt:`2026-12-${20+n}T10:00:00.000Z`,
   source:{provider:'opendota',fetchedAt:now,payloadSha256:'a'.repeat(64)},
   sides:[{side:'radiant',externalTeamId:'600',name:'Synthetic Team',players:registration.map((p,i)=>({
    accountId:replacement&&i===4?'2999':String(2000+i),name:i===4?alias.professionalName:p.name,persona:null,heroId:null
   }))},{side:'dire',externalTeamId:'601',name:'Synthetic Opponent'}]}))});
 const history=recentHistory([list],'Synthetic Team',now);
 const five=recentFive(history.groups[0]!,now,new Map(),[]);
 const members:MapMember[]=registration.map(p=>({id:p.providerPlayerId,name:p.name,locked:false,current:null}));
 return {registration,alias,directory,history,five,members};
}

test.each([0,3,4])('reviewed API alias completes the form with %i existing choices without assigning by elimination',locked=>{
 const f=fixture();
 for(let i=0;i<locked;i++)f.members[i]={...f.members[i]!,locked:true,
  current:{id:String(2000+i),name:'Synthetic saved nickname '+i,teamId:null,teamName:null}};
 const original=structuredClone(f.members),source=structuredClone(f.five);
 const side=f.five.map.sides.find(s=>s.side===f.five.side)!.players!;
 expect(completeAssignments(side,f.members,recentMatches(f.five,f.members).assignments)).toBe(false);
 const prepare=()=>addProfessionalAliases([f.five],f.registration,new Set(f.members.flatMap(m=>m.current?[m.current.id]:[])),
  f.history.priorAppearance,f.directory,[f.alias])[0]!;
 const reviewed=prepare(),view=recentMatches(reviewed,f.members);
 expect(view.assignments).toEqual({2000:'700',2001:'701',2002:'702',2003:'703',2004:'704'});
 expect(completeAssignments(side,f.members,view.assignments)).toBe(true);
 expect(view.matches.find(m=>m.label.source==='professional_alias')).toMatchObject({member:{id:'704'},conflict:false});
 expect(recentMatches(prepare(),f.members)).toEqual(view);
 expect(f.members).toEqual(original);expect(f.five).toEqual(source);
});

test('a stand-in and a different provider player cannot inherit the reviewed alias',()=>{
 for(const replacement of [false,true]){
  const f=fixture(replacement);
  if(!replacement)f.registration[4]!.providerPlayerId='799';
  const reviewed=addProfessionalAliases([f.five],f.registration,new Set(),f.history.priorAppearance,f.directory,[f.alias])[0]!;
  const side=reviewed.map.sides.find(s=>s.side===reviewed.side)!.players!;
  expect(reviewed.labels.some(l=>l.source==='professional_alias')).toBe(false);
  expect(completeAssignments(side,f.members,recentMatches(reviewed,f.members).assignments)).toBe(false);
 }
});
