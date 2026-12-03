import type {StageHistoryOrganization} from '@dota/contracts';
import registry from './reviewed-stage-organizations.json' with {type:'json'};

type Proof=Omit<StageHistoryOrganization,'decision'>;
type Team=Pick<Proof,'externalTeamId'|'name'|'matchIds'>;
type Stage=Pick<Proof,'reviewedAt'|'leagueId'|'evidenceSha256'>&{label:string;teams:Record<string,Team>};
const stages:Readonly<Record<string,Stage>>=registry;

export function reviewedOrganizationStages(){
 return Object.entries(stages).map(([id,{label,leagueId,reviewedAt,teams}])=>({id,label,leagueId,reviewedAt,
  teams:Object.entries(teams).map(([providerTeamId,team])=>({providerTeamId,...team})).sort((a,b)=>a.name.localeCompare(b.name))
 })).sort((a,b)=>b.reviewedAt.localeCompare(a.reviewedAt));
}

export function reviewedStageOrganization(tournamentId:string,providerTeamId:string):Proof|undefined{
 const stage=stages[tournamentId];
 const team=stage?.teams[providerTeamId];
 if(!stage||!team)return undefined;
 return {...team,leagueId:stage.leagueId,reviewedAt:stage.reviewedAt,evidenceSha256:stage.evidenceSha256};
}
