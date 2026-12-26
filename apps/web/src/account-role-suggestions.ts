import type {AccountFive} from '../../api/src/modules/upcoming/account-five-contract';
import type {AccountRoleReport} from '../../api/src/modules/upcoming/account-role-contract';
export function suggestedAccountRoles(current:Pick<AccountFive,'revision'|'players'|'roles'>,report:AccountRoleReport,assignments:Record<string,number>,edited:boolean){
 if(edited||current.roles||Object.values(assignments).some(v=>v!==undefined)||report.revision!==current.revision||report.status!=='ready')return null;
 const ids=current.players.map(p=>p.accountId);
 if(ids.length!==5||new Set(report.players.map(p=>p.accountId)).size!==5||report.players.some(p=>!ids.includes(p.accountId)||p.rolePos===null||p.n<3||p.reasons.length)||new Set(report.players.map(p=>p.rolePos)).size!==5)return null;
 return Object.fromEntries(report.players.map(p=>[p.accountId,p.rolePos!])) as Record<string,number>;
}
