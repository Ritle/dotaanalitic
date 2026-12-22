import type {RosterCatalogueCandidate,TournamentMapAccount} from '@dota/contracts';

export type MapMember={
 id:string;name:string|null;locked:boolean;current:RosterCatalogueCandidate|null;
};
const normalize=(value:string|null)=>value?.normalize('NFKC').trim().toLowerCase();

// Propose only a one-to-one match. A known account takes precedence over
// labels, and an unresolved player is never assigned by elimination.
export function mapAssignments(players:TournamentMapAccount[],members:MapMember[]){
 const assigned:Record<string,string>={};
 const options=new Map<string,string[]>();
 for(const p of players){
  const known=members.filter(m=>m.current?.id===p.accountId);
  if(known.length===1){
   assigned[p.accountId]=known[0]!.id;
   continue;
  }
  const labels=[normalize(p.name),normalize(p.persona)].filter(Boolean);
  options.set(p.accountId,members.filter(m=>!m.locked&&m.name&&labels.includes(normalize(m.name))).map(m=>m.id));
 }
 for(const [account,ids] of options){
  const [id]=ids;
  if(id&&ids.length===1&&!Object.values(assigned).includes(id)&&
    [...options.values()].filter(list=>list.includes(id)).length===1)assigned[account]=id;
 }
 return assigned;
}

export function completeAssignments(players:TournamentMapAccount[],members:MapMember[],assigned:Record<string,string>){
 const ids=players.map(p=>assigned[p.accountId]);
 return players.length===5&&members.length===5&&new Set(ids).size===5&&
  members.every(m=>ids.includes(m.id)&&(!m.locked||
   players.some(p=>p.accountId===m.current?.id&&assigned[p.accountId]===m.id)));
}
