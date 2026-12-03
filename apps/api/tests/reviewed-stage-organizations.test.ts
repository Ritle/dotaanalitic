import {expect,test} from 'vitest';
import {ReviewedOrganizationStagesSchema,StageHistoryOrganizationSchema} from '@dota/contracts';
import registry from '../src/modules/upcoming/reviewed-stage-organizations.json';
import {reviewedOrganizationStages,reviewedStageOrganization} from '../src/modules/upcoming/reviewed-stage-organizations.js';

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
test('lists verified Wallachia group-stage teams and excludes entrants with insufficient evidence',()=>{
 const stage=ReviewedOrganizationStagesSchema.parse(reviewedOrganizationStages()).find(s=>s.id==='21967')!;
 expect(stage.teams).toHaveLength(9);
 expect(new Set(stage.teams.flatMap(t=>t.matchIds)).size).toBe(28);
 expect(stage.teams.find(t=>t.externalTeamId==='10150633')?.name).toBe('Pipsqueak+4');
 expect(reviewedStageOrganization(stage.id,'137885')).toBeUndefined();
});
