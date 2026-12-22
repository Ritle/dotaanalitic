import {createHash} from 'node:crypto';
import {expect,test} from 'vitest';
import {TournamentReviewListSchema,RecentFiveSchema} from '@dota/contracts';
import {recentGroups,recentFive,parseReviewList,parseLeagueList} from '../src/modules/upcoming/recent-fives.js';

const now='2026-12-22T11:00:00.000Z',startedAt='2026-12-21T11:00:00.000Z';
const game=(mapId:string,team='200',swap=false)=>({
 mapId,status:'ready',startedAt,
 source:{provider:'valve',scope:'roster_review_only',leagueId:'2',seriesId:'5',fixtureId:'6',fetchedAt:now,payloadSha256:'b'.repeat(64)},
 sides:['radiant','dire'].map((side,i)=>{
  const home=swap?i===0:i===1;
  return {side,externalTeamId:home?team:'100',name:home?'Mock-Team':'Mock Team Academy',
   players:Array.from({length:5},(_,k)=>({accountId:String((home?200:100)+k),heroId:String(1+5*i+k),name:null,persona:null}))};
 })
});
const list=(...maps:unknown[])=>TournamentReviewListSchema.parse({maps,tournamentId:'1',leagueId:'2',leagueName:'Mock',
 grid:{fetchedAt:now,payloadSha256:'a'.repeat(64)},checkedAt:now});
const groups=(...maps:unknown[])=>recentGroups([list(...maps)],' Mock_team ',now);
test('a league-only map can inform recent fives but never passes as a stage fixture',()=>{
 const data={leagueId:'2',leagueName:'Other event',checkedAt:now,startsAt:startedAt,endsAt:now,
  grid:{fetchedAt:now,payloadSha256:'c'.repeat(64)},maps:[game('9001'),game('9002','201')].map(m=>{
   const {fixtureId,...source}=m.source;
   return {...m,source:{...source,scope:'league_roster_only'}};
  })};
 const row=(body=JSON.stringify(data))=>({body,digest:createHash('sha256').update(body).digest('hex'),
  checked:new Date(now),league_id:'2'});
 const league=parseLeagueList(row());
 expect(()=>parseReviewList(row(),'99')).toThrow();
 expect(()=>parseLeagueList({...row(),league_id:'3'})).toThrow('invalid_binding');
 expect(()=>parseLeagueList({...row(),digest:'x'})).toThrow('invalid_cache');
 expect(()=>parseLeagueList(row(JSON.stringify({...data,endsAt:startedAt})))).toThrow();
 const [group]=recentGroups([league,list(game('9001'))],'Mock Team',now);
 const five=recentFive(group!,now,new Map(),[]);
 expect(five).toMatchObject({count:2,map:{source:{scope:'league_roster_only'}}});
 expect(five.map.source).not.toHaveProperty('fixtureId');
});
test('same Steam five survives team ID and side changes, repeated stages do not inflate counts',()=>{
 const first=game('9001'),last=game('9002','201',true);
 last.sides[0]!.players.reverse();
 const rows=recentGroups([list(first),list(last),list(first)],'mock team',now);
 expect(rows).toHaveLength(1);
 const result=recentFive(rows[0]!,now,new Map(),[]);
 expect(result).toMatchObject({count:2,teamIds:['201','200'],leagueIds:['2'],side:'radiant',map:{mapId:'9002'}});
 expect(RecentFiveSchema.safeParse({...result,labels:[{name:'Alias',accountId:'100',observedAt:now,source:'local'}]}).success).toBe(false);
 expect(recentGroups([list(first),list(first)],'mock team',now)).toHaveLength(0);
});
test('rejects substitutions, same-name opponents, conflicting receipts, stale and future maps',()=>{
 const first=game('9001'),next=game('9002');
 next.sides[1]!.players[0]!.accountId='700';
 expect(groups(first,next)).toHaveLength(0);
 expect(groups(first,next,game('9003'),{...next,mapId:'9004'})).toHaveLength(2);
 next.sides[0]!.name='Mock Team';
 expect(groups(first,next,{...next,mapId:'9003'})).toHaveLength(0);
 expect(recentGroups([list(first,game('9002')),list(game('9001','900'))],'mock team',now)).toHaveLength(0);
 for(const time of ['2026-11-01T12:00:00.000Z','2027-01-21T11:00:00.000Z'])
  expect(recentGroups([list(first,game('9002'))],'mock team',time)).toHaveLength(0);
});
function detail(team=200,account=200,start=startedAt){
 const rawBody=JSON.stringify({match_id:9001,start_time:Date.parse(start)/1000,duration:1500,radiant_win:true,
  radiant_team_id:100,dire_team_id:team,players:Array.from({length:5},(_,i)=>({
   player_slot:128+i,account_id:i===0?account:200+i,personaname:i===0?'Alias':null})).reverse()});
 return {rawBody,source:{endpoint:'/matches/9001',fetchedAt:now,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
test('only a bound detailed map can add its spellings, Valve records stay unchanged',()=>{
 const group=groups(game('9001'),game('9002'))[0]!;
 const read=(receipt:unknown)=>recentFive(group,now,new Map([['9001',receipt]]),[]);
 const result=read(detail());
 expect(result.labels).toEqual([{name:'Alias',source:'detail',accountId:'200',mapId:'9001',observedAt:now}]);
 expect(result.map.sides[1]?.players?.[0]?.persona).toBeNull();
 for(const wrong of [detail(201),detail(200,800),detail(200,200,'2026-12-21T12:00:00.000Z'),{...detail(),rawBody:'{}'}])
  expect(read(wrong).labels).toEqual([]);
});
test('receipts remain bound to their digest, stage, clock and league',()=>{
 const data=list(game('9001')),body=JSON.stringify(data);
 const row={body,digest:createHash('sha256').update(body).digest('hex'),checked:new Date(now),league_id:'2'};
 expect(parseReviewList(row,'1')).toEqual(data);
 expect(()=>parseReviewList(row,'3')).toThrow('invalid_binding');
 for(const change of [{digest:'bad'},{checked:new Date(startedAt)},{league_id:'3'}])
  expect(()=>parseReviewList({...row,...change},'1')).toThrow();
});
