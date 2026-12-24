import type {RecentLeagueList,TournamentReviewList} from '@dota/contracts';
import type {AccountAppearance} from './account-evidence-contract.js';
import {teamLabel} from './tournament-map-receipt.js';

export type EvidenceSlot={account:string;map:string;slot:number;teamId?:string|null;name?:string|null;
 leagueId?:string;started?:Date;fetched?:Date};
type Hit=Omit<AccountAppearance,'maps'> & {side:string};
const numeric=(id:string|undefined|null):id is string=>!!id&&/^[1-9]\d{0,18}$/.test(id);

// Separate observations by organization even when a team tag and all five IDs agree.
// These groups explain an owner's candidate, never select or confirm the account.
export function accountAppearances(accounts:string[],name:string|null,at:string,
 list:TournamentReviewList|null|undefined,recent:RecentLeagueList[],slots:EvidenceSlot[]){
 const label=teamLabel(name),wanted=new Set(accounts);
 const result=new Map<string,AccountAppearance[]>();
 if(!label)return result;
 const hits=new Map<string,Map<string,Hit|null>>();
 const stageIds=new Set(list?.maps.map(m=>m.mapId));
 function add(account:string,hit:Hit){
  if(!wanted.has(account)||hit.startedAt>=hit.fetchedAt||hit.fetchedAt>at)return;
  const byMap=hits.get(account)??new Map<string,Hit|null>();
  const prev=byMap.get(hit.mapId);
  if(prev===null)return;
  if(prev&&(prev.side!==hit.side||prev.teamId!==hit.teamId||prev.startedAt!==hit.startedAt||prev.leagueId!==hit.leagueId))
   byMap.set(hit.mapId,null);
  else if(!prev||prev.source==='recent'&&hit.source==='archive')byMap.set(hit.mapId,hit);
  hits.set(account,byMap);
 }
 for(const receipt of list?[list]:recent){
  if(receipt.checkedAt>at)continue;
  for(const map of receipt.maps){
   if(map.status!=='ready'||map.source.fetchedAt>receipt.checkedAt||
     (!list&&Date.parse(map.startedAt)<Date.parse(at)-30*86400000))continue;
   const sides=map.sides.filter(s=>teamLabel(s.name)===label);
   const side=sides[0];
   if(sides.length!==1||!side?.externalTeamId)continue;
   for(const p of side.players??[])add(p.accountId,{source:list?'stage':'recent',provider:map.source.provider,
    teamId:side.externalTeamId,leagueId:receipt.leagueId,mapId:map.mapId,side:side.side,
    startedAt:map.startedAt,fetchedAt:map.source.fetchedAt});
  }
 }
 for(const s of slots){
  if(stageIds.has(s.map)||!s.started||!s.fetched||!numeric(s.teamId)||!numeric(s.leagueId)||!numeric(s.map)||
    teamLabel(s.name??null)!==label)continue;
  add(s.account,{source:'archive',provider:'opendota',teamId:s.teamId,leagueId:s.leagueId,mapId:s.map,
    side:s.slot<5?'radiant':'dire',startedAt:s.started.toISOString(),fetchedAt:s.fetched.toISOString()});
 }
 for(const [account,byMap] of hits){
  const groups=new Map<string,AccountAppearance>();
  for(const hit of byMap.values()){
   if(!hit)continue;
   const key=[hit.source,hit.leagueId,hit.teamId].join(':');
   const prev=groups.get(key);
   if(prev)prev.maps++;
   if(!prev||hit.startedAt>prev.startedAt||hit.startedAt===prev.startedAt&&BigInt(hit.mapId)>BigInt(prev.mapId)){
    const {side,...row}=hit;
    groups.set(key,{...row,maps:prev?.maps??1});
   }
  }
  const sorted=[...groups.values()].sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||a.teamId.localeCompare(b.teamId));
  if(sorted.length)result.set(account,sorted.slice(0,5));
 }
 return result;
}
