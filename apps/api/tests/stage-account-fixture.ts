import {createHash} from 'node:crypto';
import {TournamentMapListSchema} from '@dota/contracts';
const sha=(body:string)=>createHash('sha256').update(body).digest('hex');
const scope={tournamentId:'9007199254740993',providerTeamId:'701'};
const five=Array.from({length:5},(_,i)=>({providerPlayerId:String(800+i),accountId:String(2000+i),playerId:String(100+i)}));
const anchors=five.slice(0,3);
const team={providerTeamId:scope.providerTeamId,name:'Synthetic',players:five.map(p=>({providerPlayerId:p.providerPlayerId,name:'Player '+p.playerId}))};
function fixture(checkedAt='2026-12-23T12:00:00.000Z'){
 const side={externalTeamId:'50',name:team.name,players:five.map(p=>({accountId:p.accountId,name:'player '+p.playerId,persona:null,heroId:null}))};
 const opponent={externalTeamId:'60',name:'Opponent'};
 const maps=[1,2].map(n=>({status:'ready',mapId:String(9000+n),startedAt:new Date(Date.parse(checkedAt)-86400000*n).toISOString(),
  source:{provider:'opendota',fetchedAt:checkedAt,payloadSha256:sha(String(n))},
  sides:[{side:'radiant',...(n===1?side:opponent)},{side:'dire',...(n===1?opponent:side)}]}));
 return TournamentMapListSchema.parse({tournamentId:scope.tournamentId,leagueId:'5',leagueName:'Synthetic',checkedAt,maps});
}
export {sha,scope,five,team,anchors,fixture};
