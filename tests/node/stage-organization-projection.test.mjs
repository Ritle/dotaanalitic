import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {projectStage,publishStage} from '../../tools/research/project-stage-organizations.mjs';

const clock='2024-01-02T03:00:00.000Z',hash='a'.repeat(64),evidenceHash='b'.repeat(64);
function fixture(){
 const stage={id:'21',league:'Synthetic',name:'Group',teams:['31','32']};
 const annual={format:'pandascore-annual-team-link-audit-v1',stages:[structuredClone(stage)],localLeagues:[{id:'25'}]};
 const meta={fetchedAt:clock,payloadSha256:hash};
 const left=['1','2','3','4','5'],right=['6','7','8','9','10'];
 const evidence={format:'annual-stage-organization-evidence-v1',stage,leagueId:'25',reviewedAt:clock,annualSha256:hash,
  sources:{meetings:{...meta,endpoint:'/tournaments/21/matches?sort=id&per_page=100&page=1'},
   rosters:{...meta,endpoint:'/tournaments/21/rosters'},grid:{...meta,url:'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=25&delay_seconds=0'},details:[]},
  teams:[{id:'31',name:'First',accounts:[...left]},{id:'32',name:'Second',accounts:[...right]}],
  series:[{id:'41',startedAt:clock,teams:['51','52'],maps:['61','62']}],
  meetings:[{id:'71',startedAt:clock,gameCount:2,teams:['31','32']}],
  maps:[{id:'61',startedAt:clock,radiant:'52',dire:'51',radiantAccounts:[...right],direAccounts:[...left]},
   {id:'62',startedAt:clock,radiant:'51',dire:'52',radiantAccounts:[...left],direAccounts:[...right]}]};
 return {evidence,annual};
}
const project=({evidence,annual})=>projectStage(evidence,annual,hash,evidenceHash);
test('projects only stage-specific sides using both lineups and reviewed map IDs',()=>{
 const f=fixture();
 f.evidence.teams[0].accounts.pop();
 const r=project(f);
 assert.deepEqual(r.proposal.teams['31'],{externalTeamId:'51',name:'First',matchIds:['61','62']});
 assert.equal(r.proposal.teams['32'].externalTeamId,'52');
 assert.deepEqual(r.unresolved,[]);
});
test('accepts a saved five from a larger registration and checks reserved accounts for duplicates',()=>{
 const f=fixture(),[team,other]=f.evidence.teams;
 team.registeredAccounts=[...team.accounts,'11'];
 team.bindingRevision=1;
 assert.equal(project(f).proposal.teams['31'].externalTeamId,'51');
 other.accounts[4]='11';
 assert.deepEqual(project(f).missingTeams,['31','32']);
 team.accounts[4]='12';
 assert.throws(()=>project(f),/Invalid saved lineup subset/);
});
test('withholds partial, inconsistent, reused and ambiguously oriented evidence',()=>{
 for(const change of [
  d=>d.maps.splice(0),
  d=>d.meetings[0].gameCount++,
  d=>d.series[0].startedAt='2024-01-01T00:00:00Z',
  d=>d.teams[0].accounts.splice(0,2),
  d=>d.teams[1].accounts[0]='1',
  d=>d.maps[0].direAccounts[0]=null,
  d=>d.maps[0].direAccounts[0]=d.maps[0].radiantAccounts[0],
  d=>d.maps[0].radiant='99',
  d=>[d.maps[1].radiant,d.maps[1].dire]=[d.maps[1].dire,d.maps[1].radiant],
  d=>d.meetings.push({...d.meetings[0],id:'72'}),
 ]){
  const f=fixture();change(f.evidence);
  assert.deepEqual(project(f).missingTeams,['31','32']);
 }
});
test('withholds a team that used two native IDs on the same stage',()=>{
 const f=fixture(),d=f.evidence;
 const later='2024-01-02T09:00:00.000Z';
 d.reviewedAt=later;
 d.series.push({id:'42',startedAt:later,teams:['53','52'],maps:['63','64']});
 d.meetings.push({...d.meetings[0],id:'72',startedAt:later});
 d.maps.push({...d.maps[1],id:'63',startedAt:later,radiant:'53'});
 const r=project(f);
 assert.deepEqual(r.missingTeams,['31']);
 assert.equal(r.proposal.teams['32'].externalTeamId,'52');
});
test('rejects membership, source and duplicate map conflicts',()=>{
 for(const change of [
  f=>f.annual.stages[0].teams.pop(),
  f=>f.evidence.sources.rosters.endpoint='/tournaments/22/rosters',
  f=>f.evidence.series.push({...f.evidence.series[0],id:'42'}),
  f=>f.evidence.annualSha256=evidenceHash
 ]){
  const f=fixture();change(f);assert.throws(()=>project(f));
 }
});
test('publishing a replay is idempotent and a conflicting revision preserves the prior entry',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'stage-publish-'));
 try{
  const file=pathToFileURL(join(directory,'catalog.json'));
  await writeFile(file,'{"20":{"prior":true}}\n');
  const {proposal}=project(fixture());
  assert.equal(await publishStage(file,'21',proposal),'added');
  const before=await readFile(file,'utf8');
  assert.equal(await publishStage(file,'21',proposal),'unchanged');
  await assert.rejects(()=>publishStage(file,'21',{...proposal,reviewedAt:'2024-02-01T00:00:00.000Z'}),/another revision/);
  assert.equal(await readFile(file,'utf8'),before);
  assert.deepEqual(JSON.parse(before)['20'],{prior:true});
 }finally{await rm(directory,{force:true,recursive:true});}
});
