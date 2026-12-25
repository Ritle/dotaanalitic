import {createHash} from 'node:crypto';
import {RostersCacheDataSchema,rosterOverlaps} from '@dota/contracts';
import {AccountFiveSchema} from './account-five-contract.js';

type Scope={tournamentId:string;teamId:string};
export type AccountFiveRosterReceipt={body:string;digest:string;fetchedAt:string;recordedAt:string};
export type AccountFiveReadiness={status:'ready'|'review'|'unavailable';reasons:string[];revision:number|null;checkedAt:string};
/** Pure, read-only gate for an owner-selected expected five. Never a prediction or attendance guarantee.
 * A caller must additionally check concurrent revisions and cross-team canonical identity conflicts.
 * null means no account-based override; an invalid override must never fall back to provider names. */
export function accountFiveReadiness(scope:Scope,input:unknown,receipt:AccountFiveRosterReceipt|null,now:Date):AccountFiveReadiness|null{
 if(!Number.isFinite(now.getTime()))throw Error('invalid_readiness_clock');
 if(input===null)return null;
 const checkedAt=now.toISOString(),parsed=AccountFiveSchema.safeParse(input);
 const result:AccountFiveReadiness={status:'review',reasons:[],revision:parsed.success?parsed.data.revision:null,checkedAt};
 const stop=(reason:string,status:AccountFiveReadiness['status']='review')=>({...result,status,reasons:[reason]});
 if(!parsed.success)return stop('account_five_invalid');
 const five=parsed.data;
 if(five.tournamentId!==scope.tournamentId||five.providerTeamId!==scope.teamId||Date.parse(five.recordedAt)>now.getTime()||
  Date.parse(five.map.startedAt)>=now.getTime()||Date.parse(five.map.fetchedAt)>now.getTime()||five.players.some(p=>Date.parse(p.profile.fetchedAt)>now.getTime())||
  five.roles?.some(r=>!five.players.some(p=>p.accountId===r.accountId)))return stop('account_five_invalid');
 if(!receipt)return stop('source_receipt_missing','unavailable');
 let raw:unknown;try{raw=JSON.parse(receipt.body);}catch{return stop('source_receipt_mismatch','unavailable');}
 const source=RostersCacheDataSchema.safeParse(raw);
 if(!source.success||createHash('sha256').update(receipt.body).digest('hex')!==receipt.digest)
  return stop('source_receipt_mismatch','unavailable');
 const snapshot=source.data;
 const fetched=Date.parse(receipt.fetchedAt),recorded=Date.parse(receipt.recordedAt);
 if(!Number.isFinite(fetched)||!Number.isFinite(recorded)||fetched>recorded||recorded>now.getTime()||
  Date.parse(snapshot.source.fetchedAt)!==fetched||snapshot.source.endpoint!==`/tournaments/${scope.tournamentId}/rosters`)
  return stop('source_receipt_mismatch','unavailable');
 if(now.getTime()-fetched>=5*60*1000)return stop('source_stale','unavailable');
 if(new Set(snapshot.data.map(t=>t.providerTeamId)).size!==snapshot.data.length)return stop('source_duplicate_team');
 const team=snapshot.data.find(t=>t.providerTeamId===scope.teamId);
 if(!team)return stop('team_not_in_roster');
 if(new Set(team.players.map(p=>p.providerPlayerId)).size!==team.players.length)return stop('source_duplicate_player');
 if(rosterOverlaps(snapshot.data,team).length)return stop('entrant_overlap');
 if(snapshot.source.payloadSha256!==five.rosterSha256)return stop('saved_five_changed');
 if(!five.roles)return stop('roles_missing');
 return {...result,status:'ready',reasons:[]};
}
