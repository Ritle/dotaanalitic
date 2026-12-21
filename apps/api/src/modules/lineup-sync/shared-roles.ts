import type {RosterCatalogueBinding} from '@dota/contracts';
import type {Complete} from './snapshot.js';

type Players=Pick<RosterCatalogueBinding,'usable'|'players'|'providerTeamId'>;

export function projectOwnerRoles(binding:Players,template:Complete|undefined,now=Date.now()){
  if(!binding.usable||!template||template.tournamentId||template.providerTeamId!==binding.providerTeamId||
     Date.parse(template.rolesConfirmedAt)>now||Date.parse(template.boundAt)>now||
     binding.players.length!==5||new Set(binding.players.map(p=>p.playerId)).size!==5)return null;
  const lineup=[];
  for(const role of template.players){
    const player=binding.players.find(p=>p.providerPlayerId===role.providerPlayerId&&p.accountId===role.accountId&&p.identityStatus==='verified');
    if(!player)return null;
    lineup.push({playerId:player.playerId,rolePos:role.role});
  }
  return {lineup,confirmedAt:template.rolesConfirmedAt};
}

/** A tournament page prepares several teams concurrently. Share one read for the whole page. */
export class SharedOwnerRoles{
  private expiresAt=0;
  private pending?:Promise<Complete[]>;
  constructor(private readonly read:()=>Promise<Complete[]>){}

  async forBinding(binding:Players){
    if(!this.pending||Date.now()>=this.expiresAt){
      this.expiresAt=Infinity;
      this.pending=this.read().finally(()=>{this.expiresAt=Date.now()+15_000;});
    }
    const templates=await this.pending;
    return projectOwnerRoles(binding,templates.find(t=>t.providerTeamId===binding.providerTeamId));
  }
}
