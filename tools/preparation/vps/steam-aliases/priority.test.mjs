import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {schedulePageEndpoint} from '../../../../packages/contracts/dist/index.js';
import {kickoffs,prioritize} from './priority.mjs';

const time=m=>new Date(Date.UTC(2026,11,1,1,m)).toISOString();
function page(number,age,changes={}){
 const body=JSON.stringify({data:[{providerMatchId:'77',name:null,status:'not_started',scheduledAt:time(45),
  tournament:{providerTournamentId:'4',name:null},league:{providerLeagueId:'2',name:null},
  eventSeries:null,seriesBestOf:3,opponents:[{providerTeamId:'51',name:'A'}],...changes}],
  source:{provider:'pandascore',adapterVersion:'test',endpoint:schedulePageEndpoint(number),
   fetchedAt:time(-age),knownAt:null,payloadSha256:'c'.repeat(64),attempts:1,rateLimitRemaining:null}});
 return {page:number,body,digest:createHash('sha256').update(body).digest('hex'),fetched_at:new Date(time(-age))};
}
test('only fresh bound future fixtures, including one known participant',()=>{
 const first=page(1,2);
 assert.deepEqual([...kickoffs([first],time(0))],[['4/51',time(45)]]);
 for(const bad of [{...first,digest:'x'},{...first,page:2},page(1,5),page(1,-1),page(1,1,{scheduledAt:time(0)})])
  assert.equal(kickoffs([bad],time(0)).size,0);
 const moved=page(3,1,{status:'canceled'});
 for(const pages of [[first,moved],[moved,first],[first,page(2,2,{scheduledAt:null})]])
  assert.equal(kickoffs(pages,time(0)).size,0);
 assert.equal(kickoffs([first,page(2,1,{providerMatchId:'78',scheduledAt:time(20)})],time(0)).get('4/51'),time(20));
});
test('earliest stage for shared account, fifth slot for teams without pair, no idle slots',()=>{
 const accounts=new Map([['1',['5/51']],['2',['4/51']],['3',['4/51','6/52']],['4',['6/52']]]
  .map(([id,teams])=>[id,new Map(teams.map(team=>[team,{team}]))]));
 const due=[...accounts.keys()].map(id=>({id}));
 const starts=new Map([['4/51',time(45)],['6/52',time(15)]]);
 assert.deepEqual(Array.from({length:10},(_,i)=>prioritize(due,accounts,starts,i).row.id),
  ['3','3','3','3','1','3','3','3','3','1']);
 assert.equal(prioritize(due.slice(1),accounts,starts,4).row.id,'3');
 assert.equal(prioritize(due,accounts,new Map(),0).row.id,'1');
 assert.equal(prioritize([],accounts,starts,0).priority,'idle');
});
