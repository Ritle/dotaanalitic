import {expect,test} from 'vitest';
import {mergeSteamHints,nextSteamReadAt} from '../src/steam-checks';
import {TournamentTeamRolesPreparationSchema,type SteamProgress} from '../../api/src/modules/catalog/lineup-templates-contract';

type Ready=Extract<SteamProgress,{status:'ready'}>;
const now=Date.parse('2026-12-01T00:00:00.000Z');
const at=(ms:number)=>new Date(now+ms).toISOString();
const status:Ready={status:'ready',asOf:at(0),pause:null,accounts:[
 {accountId:'1',state:'matched',at:at(0)},
 {accountId:'2',state:'no_match',at:at(0)}
]};
test('completed checks stop polling and an immediate job does not bypass the minimum interval',()=>{
 expect(nextSteamReadAt(status,now)).toBeNull();
 const mixed:Ready={...status,accounts:[...status.accounts,{accountId:'3',state:'queued',at:null},
  {accountId:'4',state:'retry',at:at(600000)}]};
 expect(nextSteamReadAt(mixed,now+60000)).toBe(now+60000);
 expect(nextSteamReadAt({...mixed,pause:{reason:'month',until:at(31*86400000)}},now+60000)).toBe(now+31*86400000);
});
test('resume respects earliest retry, global pause and network backoff',()=>{
 const pending:Ready={...status,accounts:[
  {accountId:'1',state:'retry',at:at(180000)},{accountId:'2',state:'refresh',at:at(600000)}]};
 expect(nextSteamReadAt(pending,now)).toBe(now+180000);
 expect(nextSteamReadAt({...pending,pause:{reason:'provider',until:at(240000)}},now)).toBe(now+240000);
 expect(nextSteamReadAt(pending,now+480000)).toBe(now+480000);
});

test('a late response or different account set cannot replace the current review',()=>{
 const team=TournamentTeamRolesPreparationSchema.parse({providerTeamId:'51',rosterSha256:'c'.repeat(64),
  registrySha256:null,revision:0,players:[],status:'review',binding:null});
 for(const change of [{asOf:at(-1)},{accounts:status.accounts.slice(1)},
  {accounts:status.accounts.map(a=>({...a,accountId:'55'}))}]){
  expect(()=>mergeSteamHints(team,status,{progress:{...status,...change},aliases:[]})).toThrow('wrong_snapshot');
 }
});

test('only unresolved registered names on the chosen side change and the source snapshot stays intact',()=>{
 const sha='a'.repeat(64);
 const team=TournamentTeamRolesPreparationSchema.parse({providerTeamId:'51',rosterSha256:sha,
  registrySha256:null,revision:0,status:'review',binding:null,
  players:[{providerPlayerId:'301',name:'Mid',linkToken:sha,status:'not_found',candidates:[]},
   {providerPlayerId:'302',name:'Support',linkToken:sha,status:'linked',
    candidates:[{id:'2',name:'Support',teamId:null,teamName:null,localPlayerId:'302'}]}],
  recentFives:[{count:2,side:'radiant',teamIds:['51'],leagueIds:['11'],checkedAt:at(0),
   map:{status:'ready',mapId:'100',startedAt:at(-3600000),
    source:{provider:'valve',scope:'league_roster_only',leagueId:'11',seriesId:'66',fetchedAt:at(0),payloadSha256:sha},
    sides:['radiant','dire'].map((side,k)=>({side,externalTeamId:String(51+k),name:'Side '+side,
     players:Array.from({length:5},(_,i)=>({accountId:String(1+5*k+i),name:null,persona:null,heroId:String(1+5*k+i)}))}))},
   labels:[{accountId:'1',name:'Former',source:'profile',observedAt:at(0)}]}]});
 const ids=['1','2','6'];
 const next:Ready={...status,accounts:ids.map(accountId=>({accountId,state:'matched',at:at(1000)}))};
 const update={progress:next,aliases:ids.map(accountId=>({accountId,name:'Mid',observedAt:at(1000)}))};
 const result=mergeSteamHints(team,next,update)![0]!;
 expect(result.labels.map(l=>[l.accountId,l.source])).toEqual([['1','profile'],['1','steam_alias']]);
 expect(team.recentFives![0]!.labels).toHaveLength(1);
 expect(result.checkedAt).toBe(at(1000));
});
