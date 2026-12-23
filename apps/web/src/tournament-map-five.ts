import type {RecentFive,RosterCatalogueCandidate,TournamentMapAccount,TournamentReviewList} from '@dota/contracts';
import type {AccountReviewTarget} from '../../api/src/modules/upcoming/account-evidence-contract';

// The league cache can change between viewing the candidate and opening the map.
export function reviewTargetAvailable(list:TournamentReviewList,target:AccountReviewTarget){
 if(list.leagueId!==target.leagueId)return false;
 const map=list.maps.find(m=>m.mapId===target.mapId);
 return map?.status==='ready'&&map.source.provider===target.provider&&map.startedAt===target.startedAt&&
  map.sides.some(s=>s.side===target.side&&s.externalTeamId===target.teamId&&
   (s.name?.trim()||null)===target.name&&s.players?.some(p=>p.accountId===target.accountId));
}

export type MapMember={
 id:string;name:string|null;locked:boolean;current:RosterCatalogueCandidate|null;
 candidates?:RosterCatalogueCandidate[];conflict?:boolean;optional?:boolean;
};
const normalize=(value:string|null)=>value?.normalize('NFKC').trim().toLowerCase();
function matches(card:RosterCatalogueCandidate,name:string|null){
 const key=normalize(name);
 return !!key&&[card.name,...card.aliases??[]].some(n=>normalize(n)===key);
}

export function tournamentChoices(list:TournamentReviewList,teamName:string|null){
 const teams=new Map<string,{name:string;id:string;matches:boolean;fives:Set<string>}>();
 const key=(value:string|null)=>normalize(value)?.replace(/[ _-]+/g,' ');
 const choices=list.maps.flatMap(map=>{
  if(map.status!=='ready')return [];
  return map.sides.flatMap(s=>{
   const id=s.externalTeamId;
   if(!s.players||!id)return [];
   const team=teams.get(id)??{id,name:s.name||'Без названия',matches:!!teamName&&key(s.name)===key(teamName),fives:new Set<string>()};
   const five=s.players.map(p=>p.accountId).sort().join(',');
   team.fives.add(five);
   teams.set(id,team);
   return [{map,side:s.side,id,five,against:map.sides.find(other=>other.side!==s.side)?.name}];
  });
 });
 const matching=[...teams.values()].filter(t=>t.matches);
 return {teams:[...teams.values()],choices,suggested:matching.length===1?matching[0]!.id:''};
}

// Propose only a one-to-one match. A known account takes precedence over
// labels, and an unresolved player is never assigned by elimination.
export function mapAssignments(players:TournamentMapAccount[],members:MapMember[],profiles:Record<string,RosterCatalogueCandidate>={},aliases:RecentFive['labels']=[]){
 const assigned:Record<string,string>={};
 const options=new Map<string,string[]>();
 for(const p of players){
  const known=members.filter(m=>m.current?.id===p.accountId);
  if(known.length){
   if(known.length!==1||known[0]!.conflict)continue;
   assigned[p.accountId]=known[0]!.id;
   continue;
  }
  const hints=aliases.filter(l=>l.accountId===p.accountId);
  const labels=[normalize(p.name),normalize(p.persona),...hints.filter(l=>!l.aliasProof).map(l=>normalize(l.name))].filter(Boolean);
  const profile=profiles[p.accountId];
  options.set(p.accountId,members.filter(m=>!m.locked&&!m.conflict&&!m.current&&(
   labels.includes(normalize(m.name))||
   hints.some(l=>l.aliasProof?.providerPlayerId===m.id&&normalize(l.name)===normalize(m.name))||
   m.candidates?.some(c=>c.id===p.accountId&&matches(c,m.name))||
   profile?.id===p.accountId&&!profile.discovery&&matches(profile,m.name)
  )).map(m=>m.id));
 }
 for(const [account,ids] of options){
  const [id]=ids;
  if(id&&ids.length===1&&!Object.values(assigned).includes(id)&&
    [...options.values()].filter(list=>list.includes(id)).length===1)assigned[account]=id;
 }
 return assigned;
}

export function assignmentLabels(five:RecentFive){
 const team=five.map.sides.find(s=>s.side===five.side)?.externalTeamId;
 return five.labels.filter(l=>l.source!=='stratz'||!!team&&(l.profileTeamId===team||l.priorAppearance?.teamId===team));
}
export function recentMatches(five:RecentFive,members:MapMember[]){
 const players=five.map.sides.find(s=>s.side===five.side)?.players??[];
 const assignments=mapAssignments(players,members,{},assignmentLabels(five));
 const matches=five.labels.flatMap(label=>members.filter(m=>(!label.aliasProof||label.aliasProof.providerPlayerId===m.id)&&normalize(m.name)===normalize(label.name)||
   label.source==='stratz'&&!!m.name&&normalize(label.name)?.replace(/_+$/,'')===normalize(m.name))
  .map(member=>({member,label,conflict:assignments[label.accountId]!==member.id})));
 const lastReview=matches.some(m=>m.conflict)?null:unpairedForReview(players,members,assignments);
 return {assignments,matches,lastReview};
}

// Show the two gaps separately. A stand-in can occupy the unmatched slot.
// Never add an account to the draft on the strength of the other four.
function unpairedForReview(players:TournamentMapAccount[],members:MapMember[],assigned:Record<string,string>){
 const ids=new Set(Object.values(assigned));
 if(players.length!==5||members.length!==5||ids.size!==4||Object.keys(assigned).length!==4||
    new Set(members.map(m=>m.id)).size!==5||new Set(players.map(p=>p.accountId)).size!==5||
    members.some(m=>m.conflict||m.locked&&!m.current||m.current&&assigned[m.current.id]!==m.id))return null;
 const member=members.find(m=>!ids.has(m.id)),account=players.find(p=>!assigned[p.accountId]);
 if(!member||!account||members.some(m=>m.id!==member.id&&m.candidates?.some(c=>c.id===account.accountId)))return null;
 return {member,accountId:account.accountId,name:account.name||account.persona};
}

// A confirmed account belongs to its player, even when that player sits out.
// The owner can require participants independently of their account links.
export function validMapFive(members:MapMember[],pairs:{memberId:string;accountId:string}[]){
 if(pairs.length!==5||new Set(pairs.map(p=>p.memberId)).size!==5||
    new Set(pairs.map(p=>p.accountId)).size!==5)return false;
 if(!pairs.every(p=>members.some(m=>m.id===p.memberId&&!m.conflict)))return false;
 return members.every(m=>{
  const pair=pairs.find(p=>p.memberId===m.id);
  if(!pair&&!m.optional)return false;
  if(!m.locked)return true;
  return pair?pair.accountId===m.current?.id:!pairs.some(p=>p.accountId===m.current?.id);
 });
}

export function completeAssignments(players:TournamentMapAccount[],members:MapMember[],assigned:Record<string,string>){
 return validMapFive(members,players.map(p=>({memberId:assigned[p.accountId]??'',accountId:p.accountId})));
}
