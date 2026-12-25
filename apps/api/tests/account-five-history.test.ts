import {expect,test} from 'vitest';
import {TournamentReviewListSchema} from '@dota/contracts';
import {fiveParticipation,readFiveArchive} from '../src/modules/upcoming/account-five-history';
const at='2026-12-26T00:00:00.000Z',startedAt='2026-12-25T00:00:00.000Z';
const accounts=['200','201','202','203','204'];
function map(id:string,swap=false,team='71'){
 return {status:'ready',mapId:id,startedAt,source:{provider:'valve',scope:'roster_review_only',leagueId:'2',seriesId:'8',fixtureId:'9',fetchedAt:at,payloadSha256:'a'.repeat(64)},
  sides:['radiant','dire'].map((side,i)=>{const home=swap?i===0:i===1;return {side,externalTeamId:home?team:'72',name:'Synthetic '+(home?'new tag':'opponent'),
   players:Array.from({length:5},(_,k)=>({accountId:String((home?200:100)+k),heroId:String(i*5+k+1),name:null,persona:null}))};})};
}
const list=(...maps:unknown[])=>TournamentReviewListSchema.parse({maps,tournamentId:'1',leagueId:'2',leagueName:'Synthetic',checkedAt:at,grid:{fetchedAt:at,payloadSha256:'b'.repeat(64)}});
test('one map once, numeric five follows side and organization changes, singleton counts',()=>{
 const a=list(map('11')),b=list(map('12',true,'73'));
 const result=fiveParticipation([a,a,b],accounts,at);
 expect(result.ids).toEqual(['11','12']);expect(result.partial).toBe(false);expect(result.leagues).toEqual(['2']);
 expect(fiveParticipation([a],accounts,at).ids).toEqual(['11']);
 expect(fiveParticipation([a],['200','201','202','100','101'],at).ids).toEqual([]);
 expect(fiveParticipation([a],[...accounts.slice(0,4),'999'],at).ids).toEqual([]);
});
test('conflicting duplicate, expired cache and future observation cannot increase count',()=>{
 expect(fiveParticipation([list(map('11')),list(map('11',false,'99'))],accounts,at)).toMatchObject({ids:[],partial:true});
 const stale=list(map('11'));stale.checkedAt='2026-12-25T12:00:00.000Z';
 expect(fiveParticipation([stale],accounts,at)).toMatchObject({ids:[],partial:true});
 expect(fiveParticipation([list(map('11'))],accounts,'2026-12-25T23:59:59.000Z').ids).toEqual([]);
 const old=map('11');old.startedAt='2026-11-25T00:00:00.000Z';
 expect(fiveParticipation([list(old)],accounts,at).ids).toEqual([]);
});
test('unconfigured archive is null coverage, never zero experience',async()=>{
 expect(await readFiveArchive(undefined,accounts,[],at)).toMatchObject({status:'not_configured',exactFiveMaps:null,knownMapsImported:null,players:accounts.map(accountId=>({accountId,maps:null}))});
});
