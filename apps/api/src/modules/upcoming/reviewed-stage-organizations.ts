import type {StageHistoryOrganization} from '@dota/contracts';
import registry from './reviewed-stage-organizations.json' with {type:'json'};
import additions from './reviewed-stage-additions.json' with {type:'json'};

type Proof=Omit<StageHistoryOrganization,'decision'>;
type Team=Pick<Proof,'externalTeamId'|'name'|'matchIds'>;
type Stage=Pick<Proof,'reviewedAt'|'leagueId'|'evidenceSha256'>&{label:string;teams:Record<string,Team>};
const stages:Readonly<Record<string,Stage>>=registry;
type Addition=Omit<Stage,'label'|'leagueId'>&{baseEvidenceSha256:string;rosterSha256:string};
const added:Readonly<Record<string,Addition>>=additions;
for(const [id,batch] of Object.entries(added)){
 const base=stages[id];
 if(!base||base.evidenceSha256!==batch.baseEvidenceSha256)throw Error('Stage evidence revision mismatch');
 const allTeams=[...Object.values(base.teams),...Object.values(batch.teams)];
 if(Object.keys(batch.teams).some(key=>Object.hasOwn(base.teams,key))||
    new Set(allTeams.map(t=>t.externalTeamId)).size!==allTeams.length)throw Error('Duplicate stage team');
}

export function archiveRosterSha(tournamentId:string){
 return added[tournamentId]?.rosterSha256;
}

type ActiveDecision={stageId:string;providerTeamId:string;decisionId:string};
export function reviewedOrganizationStages(decisions:ActiveDecision[]=[]){
 const active=new Map(decisions.map(d=>[d.stageId+'/'+d.providerTeamId,d.decisionId]));
 return Object.entries(stages).map(([id,{label,leagueId,reviewedAt,teams}])=>({id,label,leagueId,reviewedAt:added[id]?.reviewedAt??reviewedAt,
  teams:Object.entries({...teams,...added[id]?.teams}).map(([providerTeamId,team])=>({providerTeamId,...team,
   ...(added[id]?{archive:{evidenceSha256:reviewedStageOrganization(id,providerTeamId)!.evidenceSha256,
    decisionId:active.get(id+'/'+providerTeamId)??null}}:{})
  })).sort((a,b)=>a.name.localeCompare(b.name))
 })).sort((a,b)=>b.reviewedAt.localeCompare(a.reviewedAt));
}

export function reviewedStageOrganization(tournamentId:string,providerTeamId:string):Proof|undefined{
 const stage=stages[tournamentId];
 const batch=added[tournamentId];
 const source=batch?.teams[providerTeamId]?batch:stage;
 const team=source?.teams[providerTeamId];
 if(!stage||!source||!team)return undefined;
 return {...team,leagueId:stage.leagueId,reviewedAt:source.reviewedAt,evidenceSha256:source.evidenceSha256};
}
