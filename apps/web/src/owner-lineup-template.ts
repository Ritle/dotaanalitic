import {TemplateLineupSchema,templateMatchesPlayers,type LineupTemplate} from '../../api/src/modules/catalog/lineup-templates-contract';
import type {RoleMember} from './role-suggestions';
export function templateLineup(rows:readonly RoleMember[]){
 const result=TemplateLineupSchema.safeParse(rows.map(p=>({playerId:p.playerId,rolePos:p.rolePos})));
 return result.success?result.data:null;
}
export function applyOwnerTemplate<T extends RoleMember>(teamId:string,rows:readonly T[],template:Pick<LineupTemplate,'teamId'|'lineup'>|null|undefined):T[]|null{
 if(!templateMatchesPlayers(teamId,rows.map(p=>p.playerId),template))return null;
 return rows.map(p=>({...p,rolePos:template.lineup.find(t=>t.playerId===p.playerId)!.rolePos}));
}
export function sameTemplateRoles(teamId:string,rows:readonly RoleMember[],template:Pick<LineupTemplate,'teamId'|'lineup'>|null|undefined){
 const applied=applyOwnerTemplate(teamId,rows,template);return !!applied&&applied.every((p,i)=>p.rolePos===rows[i]!.rolePos);
}
