import {expect,test} from 'vitest';
import {createHash} from 'node:crypto';
import {accountFiveReadiness} from '../src/modules/upcoming/account-five-readiness';
const now=new Date('2026-12-25T10:00:00Z'),at='2026-12-25T09:59:00.000Z';
const scope={tournamentId:'901',teamId:'701'};
const selection={...scope,providerTeamId:'701',revision:2,recordedAt:at,rosterSha256:'a'.repeat(64),
 map:{id:'10',provider:'valve',side:'dire',teamId:'20',startedAt:'2026-12-24T10:00:00Z',fetchedAt:at,sha256:'b'.repeat(64)},
 players:Array.from({length:5},(_,i)=>({accountId:String(101+i),name:'Synthetic '+i,profile:{source:'local',fetchedAt:at,sha256:'c'.repeat(64)}})),
 roles:Array.from({length:5},(_,i)=>({accountId:String(101+i),rolePos:i+1})),basis:'owner_selected_map_participants'};
delete (selection as Partial<typeof selection>).teamId;
const snapshot={data:[{providerTeamId:'701',name:'Synthetic',players:Array.from({length:5},(_,i)=>({providerPlayerId:String(801+i),name:'Disputed '+i}))}],
 source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:'/tournaments/901/rosters',fetchedAt:at,knownAt:null,payloadSha256:'a'.repeat(64),attempts:1,rateLimitRemaining:null}};
function receipt(value:unknown=snapshot){const body=JSON.stringify(value);return{body,digest:createHash('sha256').update(body).digest('hex'),fetchedAt:at,recordedAt:at};}
const check=(value:unknown=selection,source:ReturnType<typeof receipt>|null=receipt())=>accountFiveReadiness(scope,value,source,now);
test('ready means owner accounts and roles, not provider nickname identity',()=>{expect(check()).toMatchObject({status:'ready',reasons:[],revision:2});});
test('absence does not override the existing provider workflow',()=>{expect(check(null)).toBeNull();});
test('roles missing is separate from identity matching',()=>{expect(check({...selection,roles:undefined})).toMatchObject({status:'review',reasons:['roles_missing']});});
test('wrong scope, duplicate accounts and foreign role fail closed',()=>{
 for(const value of [{...selection,tournamentId:'902'},{...selection,players:Array(5).fill(selection.players[0])},{...selection,roles:selection.roles.map((r,i)=>i? r:{...r,accountId:'999'})}])
  expect(check(value)?.reasons).toEqual(['account_five_invalid']);
});
test('unavailable, altered and stale receipts cannot become ready',()=>{
 expect(check(selection,null)?.reasons).toEqual(['source_receipt_missing']);
 expect(check(selection,{...receipt(),digest:'d'.repeat(64)})?.reasons).toEqual(['source_receipt_mismatch']);
 expect(accountFiveReadiness(scope,selection,receipt(),new Date('2026-12-25T10:04:00Z'))?.reasons).toEqual(['source_stale']);
});
test('changed registration requires owner review even with saved roles',()=>{
 expect(check(selection,receipt({...snapshot,source:{...snapshot.source,payloadSha256:'d'.repeat(64)}}))?.reasons).toEqual(['saved_five_changed']);
 expect(check(selection,receipt({...snapshot,data:[]}))?.reasons).toEqual(['team_not_in_roster']);
});
test('future clocks and mismatched endpoint reject source',()=>{
 expect(check({...selection,recordedAt:'2026-12-25T10:01:00Z'})?.reasons).toEqual(['account_five_invalid']);
 expect(check(selection,receipt({...snapshot,source:{...snapshot.source,endpoint:'/tournaments/999/rosters'}}))?.reasons).toEqual(['source_receipt_mismatch']);
});
test('duplicate registration keys and overlapping entrants remain reviewable',()=>{
 expect(check(selection,receipt({...snapshot,data:[snapshot.data[0],snapshot.data[0]]}))?.reasons).toEqual(['source_duplicate_team']);
 expect(check(selection,receipt({...snapshot,data:[{...snapshot.data[0],players:[snapshot.data[0]!.players[0],snapshot.data[0]!.players[0]]}]}))?.reasons).toEqual(['source_duplicate_player']);
 expect(check(selection,receipt({...snapshot,data:[snapshot.data[0],{...snapshot.data[0],providerTeamId:'702'}]}))?.reasons).toEqual(['entrant_overlap']);
});
