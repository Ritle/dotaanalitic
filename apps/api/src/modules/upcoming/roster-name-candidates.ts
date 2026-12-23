import type {RosterCatalogueCandidate,TournamentTeamPreparation} from '@dota/contracts';
import {discoveryQuery,rankPlayerCandidatesByHistory} from '@dota/ingestion';

/** Callers supply local, registry, then discovery cards in order of numeric evidence. */
export function mergePlayerSuggestions(candidates:readonly RosterCatalogueCandidate[],query:string,roster:boolean,
 hints:readonly RosterCatalogueCandidate[]=[]){
 const key=discoveryQuery(query);
 const exact=candidates.filter(p=>[p.name,...p.aliases??[]].some(n=>discoveryQuery(n)===key));
 const selected=exact.length?exact:roster?rosterNameCandidates(candidates,query):candidates;
 // A directory can have the exact spelling while the verified local card
 // uses a different nickname. Preserve numeric evidence for that same ID.
 const local=new Map(candidates.filter(p=>p.localPlayerId&&!p.discovery).map(p=>[p.id,p]));
 const unique=new Map<string,RosterCatalogueCandidate>();
 for(const p of [...selected,...hints]){
  const previous=unique.get(p.id);
  if(!previous){
   const card=local.get(p.id);
   unique.set(p.id,card&&p.liquipedia?{...card,liquipedia:p.liquipedia}:card??p);
  }
  else if(p.liquipedia)unique.set(p.id,{...previous,liquipedia:p.liquipedia});
 }
 // Rank using the spelling that matched the directory. Do not copy it
 // into the local card's stored aliases or lose a match at the page limit.
 const matched=new Map(exact.map(p=>[p.id,p]));
 const ranked=rankPlayerCandidatesByHistory([...unique.values()].map(p=>
   matched.has(p.id)?{...matched.get(p.id)!,proMaps:p.proMaps}:p),query);
 return ranked.slice(0,25).map(p=>unique.get(p.id)!);
}

/** Within recent team maps only, nickname variants may suggest a card for owner review. */
export function recentMapNameCandidates(rows:NonNullable<TournamentTeamPreparation['recentAccounts']>,query:string){
 const q=discoveryQuery(query);
 if(!q)return [];
 return rows.flatMap(row=>{
  const names=[row.account.name,...row.account.aliases??[],row.nameAtMatch??''].map(discoveryQuery);
  const matches=names.some(n=>{
   if(n===q)return true;
   const words=n.match(/[a-z0-9]+/g)??[];
   if(/^[a-z]{3,5}$/.test(q)&&words.length===q.length&&words.map(w=>w[0]).join('')===q)return true;
   return /^[a-z]{5,}$/.test(q)&&words.some(w=>w.startsWith(q)&&w.length<=q.length+2);
  });
  return matches?[{...row.account,reason:`Pro-карта ${row.matchId} · ${row.startedAt.slice(0,10)} · карт в выборке: ${row.maps}. Проверьте аккаунт.`}]:[];
 });
}

/** Conservative automatic discovery only. A name never verifies an account or attendance. */
export function rosterNameCandidates(candidates:readonly RosterCatalogueCandidate[],query:string):RosterCatalogueCandidate[]{
 const q=discoveryQuery(query);if(!q)return [];
 const names=(p:RosterCatalogueCandidate)=>[p.name,...p.aliases??[]].map(discoveryQuery);
 const exact=candidates.filter(p=>names(p).includes(q));if(exact.length)return exact;
 if(!/[\p{L}\p{N}]/u.test(q))return [];
 const compact=(s:string)=>s.replace(/[^\p{L}\p{N}]/gu,'');
 const escaped=q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 const token=new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`,'u');
 return candidates.filter(p=>names(p).some(n=>token.test(n)||compact(q).length>=3&&compact(n)===compact(q)));
}
