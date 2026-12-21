import {LineupTemplateReportSchema} from '../../api/src/modules/catalog/lineup-templates-contract';

export function confirmedTeamLineup(teamId:string,cutoffAt:string,value:unknown){
 const result=LineupTemplateReportSchema.safeParse(value);
 if(!result.success||result.data.teamId!==teamId)return null;
 const {shared,current}=result.data;
 const template=shared?(shared.roles?{teamId,...shared.roles}:null):current;
 if(!template||template.teamId!==teamId||!(Date.parse(template.confirmedAt)<=Date.parse(cutoffAt)))return null;
 return {...template,lineup:template.lineup.map(p=>({...p,isStandin:false})).sort((a,b)=>a.rolePos-b.rolePos)};
}

/** Copy owner-confirmed identities, never provider guesses or names, into a new map. */
export function confirmedMapLineups(teamAId:string,teamBId:string,cutoffAt:string,a:unknown,b:unknown){
 if(!teamAId||teamAId===teamBId)return null;
 const ta=confirmedTeamLineup(teamAId,cutoffAt,a),tb=confirmedTeamLineup(teamBId,cutoffAt,b);
 if(!ta||!tb)return null;
 if(new Set([...ta.lineup,...tb.lineup].map(p=>p.playerId)).size!==10)return null;
 return {lineupA:ta.lineup,lineupB:tb.lineup};
}
