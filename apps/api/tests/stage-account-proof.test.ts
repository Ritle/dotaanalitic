import {test,expect} from 'vitest';
import {matchRegisteredFive} from '../src/modules/upcoming/stage-account-proof';
import {scope,five,team,anchors,fixture} from './stage-account-fixture';

const match=(list=fixture(),known=anchors,entries=[team],at=list.checkedAt)=>matchRegisteredFive(entries,scope.providerTeamId,known,list,at);
test('registered five follows sides, requires independent days and three or four established accounts',()=>{
 expect(match()).toMatchObject({days:2,accounts:five.slice(3).map(({providerPlayerId,accountId})=>({providerPlayerId,accountId}))});
 expect(match(fixture(),five.slice(0,4))?.accounts).toHaveLength(1);
 expect(match(fixture(),anchors.slice(0,2))).toBeNull();
 expect(match(fixture(),[anchors[0]!,anchors[1]!,anchors[1]!])).toBeNull();
 expect(match(fixture(),anchors,[team,{...team,name:'Other',providerTeamId:'702'}])).toBeNull();
 expect(match(fixture(),anchors,[team,{...team,name:'Other',providerTeamId:'702',players:[{providerPlayerId:'999',name:'PLAYER 104'}]}])).toBeNull();
});
test('rejects repeated evidence, changes of lineup, nickname, organization and future or expired receipts',()=>{
 const list=fixture();
 expect(match(list,anchors,[team],'2026-12-23T18:00:00.000Z')).toBeNull();
 expect(match(list,anchors,[team],'2026-12-23T11:59:59.000Z')).toBeNull();
 const first=list.maps[0]!,second=list.maps[1]!;
 if(first.status!=='ready'||second.status!=='ready')throw Error('fixture');
 const side=second.sides[1];
 for(const changes of [{externalTeamId:'51'},{name:'Synthetic.QuestionMark'},{players:undefined},
  ...[0,4].map(i=>({players:side.players!.map((p,j)=>i===j?{...p,accountId:'888'}:p)})),
  {players:side.players!.map((p,i)=>i===3?{...p,name:null,persona:p.name}:p)}]){
  expect(match({...list,maps:[first,{...second,sides:[second.sides[0],{...side,...changes}]}]})).toBeNull();
 }
 expect(match({...list,maps:[first,{...second,mapId:first.mapId}]})).toBeNull();
 expect(match({...list,maps:[first,{...second,startedAt:first.startedAt}]})).toBeNull();
 const other={...second.sides[0],players:side.players!.map((p,i)=>({...p,name:null,accountId:i===3?p.accountId:String(3100+i)}))};
 expect(match({...list,maps:[first,second,{...second,mapId:'9010',sides:[other,{side:'dire',externalTeamId:'80',name:'Other'}]}]})).toBeNull();
});
