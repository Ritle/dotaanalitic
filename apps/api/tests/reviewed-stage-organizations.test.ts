import {expect,test} from 'vitest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {ReviewedOrganizationStagesSchema,StageHistoryOrganizationSchema} from '@dota/contracts';
import registry from '../src/modules/upcoming/reviewed-stage-organizations.json';
import {reviewedOrganizationStages,reviewedStageOrganization} from '../src/modules/upcoming/reviewed-stage-organizations.js';
import playoffReport from '../../../docs/evidence/dl30-playoff-organization-review-20261208.json';
import stageAudit from '../../../docs/evidence/bo3-stage-source-audit-20261208.json';

test('EPL Group A suggests only the two organizations verified on both sides of the same map',()=>{
 const bytes=readFileSync(new URL('../../../docs/evidence/bo3-stage-source-audit-20261208.json',import.meta.url),'utf8').replace(/\r\n/g,'\n');
 const group=stageAudit.stages.find(s=>s.stage==='22590')!;
 const match=group.evidence.retrospectiveMapIdentityCheck!.proof.find(p=>p.fixture==='1859677')!;
 const digest=createHash('sha256').update(bytes).digest('hex');
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id===group.stage)!;
 expect(stage.teams).toHaveLength(2);
 for(const [side,team] of match.teams.entries()){
  expect([team.radiantMatches,team.direMatches]).toEqual(side===0?[5,0]:[0,5]);
  const proof=reviewedStageOrganization(stage.id,team.team);
  expect(proof).toMatchObject({leagueId:group.evidence.valveLeague,externalTeamId:match.nativeTeams[side],matchIds:[match.map],evidenceSha256:digest});
  expect(stage.teams).toContainEqual({providerTeamId:team.team,name:proof!.name,externalTeamId:match.nativeTeams[side],matchIds:[match.map]});
  expect(reviewedStageOrganization('22591',team.team)).toBeUndefined();
 }
});

test('DL30 playoff cards project the eight reviewed teams and cite the playoff report',()=>{
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id===playoffReport.stage)!;
 const bytes=readFileSync(new URL('../../../docs/evidence/dl30-playoff-organization-review-20261208.json',import.meta.url));
 const digest=createHash('sha256').update(bytes).digest('hex');
 expect(stage.teams).toHaveLength(8);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(11);
 for(const team of playoffReport.teams){
  const expected={externalTeamId:team.native,name:team.name,matchIds:team.swissMapIds};
  expect(stage.teams).toContainEqual({providerTeamId:team.panda,...expected});
  expect(reviewedStageOrganization(stage.id,team.panda)).toMatchObject({...expected,leagueId:playoffReport.league,evidenceSha256:digest});
 }
 expect(reviewedStageOrganization(stage.id,'138494')).toBeUndefined(); // Swiss participant outside the eight.
});

test('all reviewed DL30 entrants resolve to distinct team IDs with the audited map coverage',()=>{
 const stage='22545';
 const proofs=Object.keys(registry[stage].teams).map(id=>
  StageHistoryOrganizationSchema.parse({...reviewedStageOrganization(stage,id),decision:null}));
 expect(proofs).toHaveLength(24);
 expect(new Set(proofs.map(p=>p.externalTeamId)).size).toBe(24);
 expect(new Set(proofs.flatMap(p=>p.matchIds)).size).toBe(17);
 expect(reviewedStageOrganization(stage,'139547')).toMatchObject({externalTeamId:'10331139',matchIds:['9114258253','9114319200']});
 expect(reviewedStageOrganization('11243','139547')).toBeUndefined();
 expect(reviewedStageOrganization(stage,'1')).toBeUndefined();
});
test('publishes the six BLAST playoffs entrants with the same evidence in both tournament views',()=>{
 const stages=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages());
 const stage=stages.find(s=>s.id==='22472')!;
 expect(stage.teams).toHaveLength(6);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(10);
 for(const {providerTeamId,...team} of stage.teams){
  expect(reviewedStageOrganization(stage.id,providerTeamId)).toMatchObject({...team,leagueId:'20208',reviewedAt:stage.reviewedAt});
 }
});
test('lists all eight 1win Essence III playoffs entrants and keeps PARIVISION scoped to the stage',()=>{
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id==='22402')!;
 expect(stage.teams).toHaveLength(8);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(13);
 expect(reviewedStageOrganization(stage.id,'135712')).toMatchObject({externalTeamId:'9824702',leagueId:'20486'});
 expect(reviewedStageOrganization('22398','135712')).toBeUndefined();
});
test('lists all eight PGL Wallachia playoffs entrants with evidence distinct from the group stage',()=>{
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id==='22010')!;
 expect(stage.teams).toHaveLength(8);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(34);
 expect(reviewedStageOrganization(stage.id,'136650')).toMatchObject({externalTeamId:'9691969',leagueId:'20279'});
 expect(reviewedStageOrganization('21967','136650')?.matchIds).not.toEqual(reviewedStageOrganization(stage.id,'136650')?.matchIds);
});
test('preserves the first nine proofs and adds exactly the seven teams from the clock review',()=>{
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id==='21967')!;
 const original=registry['21967'];
 const bytes=readFileSync(new URL('../../../docs/evidence/wallachia-21967-team-clocks.json',import.meta.url),'utf8').replace(/\r\n/g,'\n');
 const report=JSON.parse(bytes) as {repeated:{panda:string;native:string;maps:string[]}[]};
 const digest=createHash('sha256').update(bytes).digest('hex');
 expect(stage.teams).toHaveLength(16);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(73);
 for(const [id,team] of Object.entries(original.teams)){
  expect(reviewedStageOrganization(stage.id,id)).toEqual({...team,reviewedAt:original.reviewedAt,leagueId:original.leagueId,evidenceSha256:original.evidenceSha256});
 }
 for(const t of stage.teams.filter(t=>!Object.hasOwn(original.teams,t.providerTeamId))){
  const expected=report.repeated.find(r=>r.panda===t.providerTeamId)!;
  expect(t.externalTeamId).toBe(expected.native);
  expect(t.archive).toEqual({evidenceSha256:digest,decisionId:null});
  expect(new Set(t.matchIds).size).toBe(Math.min(10,expected.maps.length));
  expect(t.matchIds.every(id=>expected.maps.includes(id))).toBe(true);
  expect(reviewedStageOrganization(stage.id,t.providerTeamId)?.evidenceSha256).toBe(digest);
 }
 expect(reviewedStageOrganization('22010','137885')).toBeUndefined();
});
