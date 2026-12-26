import {test,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {accountFivePreparation} from '../src/modules/upcoming/account-five-preparation';
import {AccountFiveSchema,AccountFivePreparationSchema} from '../src/modules/upcoming/account-five-contract';
import {syntheticRoleReport} from '../../../tests/helpers/account-role-report';
const at='2026-12-26T10:00:00.000Z',now=new Date(at),sha='a'.repeat(64);
const five=AccountFiveSchema.parse({tournamentId:'71',providerTeamId:'75',revision:2,recordedAt:at,rosterSha256:sha,basis:'owner_selected_map_participants',
 map:{id:'91',teamId:'92',side:'radiant',provider:'valve',startedAt:'2026-12-25T10:00:00.000Z',fetchedAt:at,sha256:sha},
 players:Array.from({length:5},(_,i)=>({accountId:String(1000+i),name:'Synthetic '+i,profile:{source:'local',fetchedAt:at,sha256:sha}}))});
const snapshot={data:[{providerTeamId:'75',name:'Synthetic',players:[]}],source:{provider:'pandascore',adapterVersion:'synthetic',endpoint:'/tournaments/71/rosters',fetchedAt:at,knownAt:null,payloadSha256:sha,attempts:1,rateLimitRemaining:null}};
function receipt(value=snapshot){const body=JSON.stringify(value);return{body,digest:createHash('sha256').update(body).digest('hex'),fetchedAt:at,recordedAt:at};}
const report=syntheticRoleReport(five.players.map(p=>p.accountId),2,at);
test('ready statistical roles retain evidence and never claim owner confirmation',()=>{
 const ready=accountFivePreparation(five,receipt(),now,report);
 expect(ready).toMatchObject({status:'ready',basis:'statistical',revision:2,report});
 expect(ready.roles?.map(r=>r.rolePos)).toEqual([1,2,3,4,5]);expect(five.roles).toBeUndefined();
 expect(AccountFivePreparationSchema.safeParse({...ready,basis:'owner'}).success).toBe(false);
 expect(AccountFivePreparationSchema.safeParse({...ready,roles:undefined}).success).toBe(false);
});
test('owner roles take precedence and omit statistical report',()=>{
 const roles=five.players.map((p,i)=>({accountId:p.accountId,rolePos:5-i}));
 expect(accountFivePreparation({...five,roles},receipt(),now,report)).toMatchObject({status:'ready',basis:'owner',roles});
 expect(accountFivePreparation({...five,roles},receipt(),now,report).report).toBeUndefined();
});
test('cache absence, ambiguity, revision mismatch and forged evidence keep role review',()=>{
 for(const r of [null,{...report,revision:3},syntheticRoleReport(five.players.map(p=>p.accountId),2,at,[1,1,3,4,5]),
  {...report,players:report.players.map(p=>({...p,topCount:0}))}]){
  expect(accountFivePreparation(five,receipt(),now,r)).toMatchObject({status:'review',basis:null,reasons:['roles_missing']});
 }
});
test('ready roles never hide source staleness, changed registration or cross-team overlap',()=>{
 const cases=[accountFivePreparation(five,null,now,report),accountFivePreparation(five,receipt(),new Date(now.getTime()+300000),report),
  accountFivePreparation(five,receipt({...snapshot,source:{...snapshot.source,payloadSha256:'b'.repeat(64)}}),now,report),
  accountFivePreparation(five,receipt(),now,report,true)];
 expect(cases.map(p=>p.reasons)).toEqual([['source_receipt_missing'],['source_stale'],['saved_five_changed'],['entrant_overlap']]);
 for(const result of cases){expect(result.basis).toBeNull();expect(result.roles).toBeUndefined();expect(result.report).toBeUndefined();}
});
