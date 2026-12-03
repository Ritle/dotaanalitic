import {expect,test} from 'vitest';
import {StageHistoryOrganizationSchema} from '@dota/contracts';
import registry from '../src/modules/upcoming/reviewed-stage-organizations.json';
import {reviewedStageOrganization} from '../src/modules/upcoming/reviewed-stage-organizations.js';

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
