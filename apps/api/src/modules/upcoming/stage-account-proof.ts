import {createHash} from 'node:crypto';
import {sql,readAccountEvidence,resolveIdentity,type Db} from '@dota/db';
import {rosterOverlaps,type ExpectedTeam,type TournamentReviewList} from '@dota/contracts';
import {parseReviewList,steamNameKey,teamLabel,type TournamentMapReceipt} from './tournament-map-receipt.js';
import {reviewedStageOrganization} from './reviewed-stage-organizations.js';

type Anchor={providerPlayerId:string;accountId:string;playerId:string};
type Entry=Pick<ExpectedTeam,'name'|'providerTeamId'|'players'>;
const day=86400000;
const nameKey=(name:string|null)=>steamNameKey(name??'');
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');

// A registration-scoped assignment only. A map name or Steam persona alone cannot link players.
export function matchRegisteredFive(entries:Entry[],teamId:string,anchors:Anchor[],list:TournamentReviewList,now:string){
 const team=entries.find(t=>t.providerTeamId===teamId);
 const at=Date.parse(now),checked=Date.parse(list.checkedAt);
 if(!team||!teamLabel(team.name)||team.players.length!==5||rosterOverlaps(entries,team).length||
    entries.filter(t=>teamLabel(t.name)===teamLabel(team.name)).length!==1||
    !Number.isFinite(at)||checked>at||at-checked>=6*3600000||'grid' in list||
    anchors.length<3||anchors.length>4)return null;
 const names=team.players.map(p=>nameKey(p.name));
 const ids=team.players.map(p=>p.providerPlayerId);
 if(names.includes('')||new Set(names).size!==5||new Set(ids).size!==5||
    anchors.some(a=>!ids.includes(a.providerPlayerId))||
    new Set(anchors.map(a=>a.providerPlayerId)).size!==anchors.length||
    new Set(anchors.map(a=>a.accountId)).size!==anchors.length||
    new Set(anchors.map(a=>a.playerId)).size!==anchors.length)return null;
 const missing=team.players.filter(p=>!anchors.some(a=>a.providerPlayerId===p.providerPlayerId));
 const wanted=new Set(missing.map(p=>nameKey(p.name)));
 if(entries.some(t=>t!==team&&t.players.some(p=>wanted.has(nameKey(p.name)))))return null;
 const assigned=new Map<string,string>(),days=new Set<string>(),maps=new Map<string,string>();
 let organization:string|undefined;
 for(const map of list.maps){
  if(map.status!=='ready'||map.source.provider!=='opendota'||map.source.fetchedAt>list.checkedAt||
     map.startedAt>=map.source.fetchedAt||maps.has(map.mapId))return null;
  if(Date.parse(map.startedAt)<at-30*day)continue;
  const sides=map.sides.filter(s=>teamLabel(s.name)===teamLabel(team.name));
  if(!sides.length)continue;
  const side=sides[0]!,players=side.players;
  if(sides.length!==1||!side.externalTeamId||!players||players.length!==5||
     organization&&organization!==side.externalTeamId||
     !anchors.every(a=>players.some(p=>p.accountId===a.accountId)))return null;
  organization=side.externalTeamId;
  for(const player of missing){
   const hits=players.filter(p=>nameKey(p.name)===nameKey(player.name));
   if(hits.length!==1)return null;
   const account=hits[0]!.accountId,prior=assigned.get(player.providerPlayerId);
   if(prior&&prior!==account||anchors.some(a=>a.accountId===account))return null;
   assigned.set(player.providerPlayerId,account);
  }
  maps.set(map.mapId,map.source.payloadSha256);
  days.add(map.startedAt.slice(0,10));
 }
 if(!organization||days.size<2||new Set(assigned.values()).size!==missing.length)return null;
 // Reject a reused organization label, a competing spelling or an appearance on
 // another side in this league, even when it occurs on a single newer map.
 for(const map of list.maps){
  if(map.status!=='ready'||Date.parse(map.startedAt)<at-30*day)continue;
  for(const side of map.sides){
   if(side.externalTeamId===organization){
    if(teamLabel(side.name)!==teamLabel(team.name))return null;
   }else if(side.players?.some(p=>wanted.has(nameKey(p.name))||[...assigned.values()].includes(p.accountId)))return null;
  }
 }
 return {policy:'registered-five-v1' as const,tournamentId:list.tournamentId,leagueId:list.leagueId,
  externalTeamId:organization,checkedAt:list.checkedAt,days:days.size,
  maps:[...maps].map(([mapId,payloadSha256])=>({mapId,payloadSha256})),
  anchors:anchors.map(a=>a.providerPlayerId).sort(),
  accounts:[...assigned].map(([providerPlayerId,accountId])=>({providerPlayerId,accountId}))};
}

export async function stageReceipt(db:Db,stage:string){
 const {rows}=await sql<TournamentMapReceipt>`SELECT body,digest,league_id,checked FROM tournament_maps.available
  WHERE stage=${stage} LIMIT 2`.execute(db);
 if(rows.length!==1)return null;
 const row=rows[0]!;
 try{return {list:parseReviewList(row,stage),digest:row.digest};}
 catch{return null;} // A malformed or mismatched receipt cannot validate this registration.
}

// Caller rechecks the registration and owner decisions in the same transaction before persisting.
export async function verifyStageAccounts(db:Db,owner:string,entries:Entry[],teamId:string,anchors:Anchor[],
 receipt:NonNullable<Awaited<ReturnType<typeof stageReceipt>>>,now:string){
 const match=matchRegisteredFive(entries,teamId,anchors,receipt.list,now);
 if(!match)return null;
 const reviewed=reviewedStageOrganization(match.tournamentId,teamId);
 if(reviewed&&(reviewed.externalTeamId!==match.externalTeamId||reviewed.leagueId!==match.leagueId))return null;
 const ids=match.accounts.map(p=>p.accountId);
 const evidence=(await readAccountEvidence(db,ids)).filter(e=>e.fetchedAt<=now&&
  (!e.eventAt||e.eventAt<=now)&&(!e.knownAt||e.knownAt<=now));
 const accounts:Anchor[]=[];
 for(const a of match.accounts){
  const identity=resolveIdentity(evidence,a.accountId,null);
  if(identity.status!=='verified'||!identity.playerId)return null;
  accounts.push({...a,playerId:identity.playerId});
 }
 const players=accounts.map(a=>a.playerId);
 if(new Set([...anchors,...accounts].map(p=>p.playerId)).size!==5)return null;
 // A historical owner choice is a veto, even if a newer binding no longer uses this account.
 const conflict=await sql`SELECT 1 FROM tournament_history_organizations
   WHERE owner_user_id=${owner}::uuid AND panda_team_id=${teamId}
    AND ((revoked_at IS NULL AND opendota_team_id<>${match.externalTeamId})
     OR (revoked_at IS NOT NULL AND opendota_team_id=${match.externalTeamId}))
  UNION ALL SELECT 1 FROM stage_history_organizations
   WHERE owner_user_id=${owner}::uuid AND panda_team_id=${teamId} AND tournament_id=${match.tournamentId}
    AND ((revoked_at IS NULL AND (opendota_team_id<>${match.externalTeamId} OR league_id<>${match.leagueId}))
     OR (revoked_at IS NOT NULL AND opendota_team_id=${match.externalTeamId}))
  UNION ALL SELECT 1 FROM provider_player_links
   WHERE owner_user_id=${owner}::uuid AND (external_player_id=ANY(${accounts.map(p=>p.providerPlayerId)}::bigint[])
    OR account_id=ANY(${ids}::text[]) OR player_id=ANY(${players}::bigint[]))
  UNION ALL SELECT 1 FROM expected_roster_catalogue_bindings b
   CROSS JOIN LATERAL jsonb_array_elements(b.binding->'players') p
   WHERE b.owner_user_id=${owner}::uuid AND (p->>'providerPlayerId'=ANY(${accounts.map(p=>p.providerPlayerId)}::text[])
    OR p->>'accountId'=ANY(${ids}::text[]) OR p->>'playerId'=ANY(${players}::text[])) LIMIT 1`.execute(db);
 if(conflict.rows.length)return null;
 const proof={...match,accounts,receiptSha256:receipt.digest};
 return {...proof,sha256:hash(JSON.stringify(proof))};
}
