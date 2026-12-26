// Synthetic test-only metadata; never publish to the working registry.
import {membershipQuery} from '../vps/history-fill/audit.mjs';
import {sha} from '../../research/research-inputs.mjs';
export function fixture(now=new Date('2026-12-26T17:00:00.000Z')){
 const at=now.toISOString(),start=Math.floor(now.getTime()/1000)-3600;
 const games=[['9001','2','501',start,1,'11','12',1,'professional','Synthetic'],
  ['9002','2','501',start+600,1,'12','11',1,'professional','Synthetic']];
 const seeds=[{id:'9001',league:'2',start,tier:'professional'}];
 const body=JSON.stringify({err:null,rowCount:1,rows:[{n:games.length,games}]});
 return {now:at,policy:{format:'history-access-policy-v1',reviewedAt:at,
  expiresAt:new Date(now.getTime()+3600000).toISOString(),coverageComplete:true,sourceRefs:['a'.repeat(64)],
  protectedMaps:[],protectedSeries:[],protectedLeagues:[],protectedWindows:[]},
  metadata:{format:'history-access-membership-v1',seeds,query:membershipQuery(['9001']),body,sha256:sha(body),fetchedAt:at},
  claimsInstalled:true,claims:[]};
}
