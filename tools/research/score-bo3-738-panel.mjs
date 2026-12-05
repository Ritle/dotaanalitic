import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {resolveIdentity} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {pinned,sha} from './research-inputs.mjs';

export const panel=()=>pinned('docs/evidence/s3-09-bo3-738-map-versions.json','93644ba4c579cd53ec5b530e280b982b207f692f6d0e084132cd131aae68b62b');
export async function buildPatchPanel(root,pc,mode,history,inventory,gaps){
  const {rows}=await panel(), build=createV1FeatureBuilder(history);
  const historyById=new Map(history.maps.map(m=>[m.matchId,m]));
  const forecasts=[];
  for(const series of rows){
    const first=series.maps[0], cutoff=String(BigInt(first.start)*1000000n);
    const early=gaps.series.find(s=>s.seriesId===series.id);
    let accounts;
    if(early){
      assert.equal(first.id,early.firstMapId);
      const sorted = [...early.players].sort((a,b)=>a.slot-b.slot);
      assert.deepEqual(sorted.map(p=>p.slot), [0,1,2,3,4,128,129,130,131,132]);
      accounts=sorted.map(p=>p.accountId);
    }else{
      const m=inventory.source.candidates.find(m=>m.matchId===first.id);
      assert(m && m.startedAtUs===cutoff && m.seriesSourceMatched);
      const players=[...m.players].sort((a,b)=>a.playerSlot-b.playerSlot);
      assert.deepEqual(players.map(p=>p.playerSlot),[0,1,2,3,4,128,129,130,131,132]);
      accounts=players.map(p=>p.sourceAccountId);
    }
    assert.equal(new Set(accounts).size, 10);
    const members=accounts.map(accountId=>{
      const identity=resolveIdentity(history.identities,accountId,null);
      assert.equal(identity.status,'verified');
      return {accountId,playerId:identity.playerId};
    });
    assert.equal(new Set(members.map(p=>p.playerId)).size, 10);
    const out=build({schemaVersion:1,cutoffAtUs:cutoff,targetMatchId:null,teamA:members.slice(0,5),teamB:members.slice(5),
      lineup:{basis:'actual_lineup_reconstructed',source:'archived first map',revision:'patch-panel-v1',selectedAtUs:history.snapshotAtUs}});
    for(const id of out.history.usedMatchIds){
      const m=historyById.get(id);
      assert(!series.maps.some(map=>map.id===id) && m.seriesKey!=='opendota:'+series.id && BigInt(m.completedAtUs)<BigInt(cutoff));
    }
    const mapProbability=out.features ? eloLink(out.features.eloDifference) : null;
    forecasts.push({series:series.id,firstMap:first.id,radiantAccounts:accounts.slice(0,5),cutoff,
      reasons:out.reasons,mapProbability,probability:mapProbability===null?null:seriesCandidateProbability(mapProbability,3)});
  }
  const file=join(root,'bo3-738-fixed-panel-'+pc+'.json'),bytes=JSON.stringify(forecasts,null,2)+'\n';
  if(mode==='panel')await writeFile(file,bytes,{flag:'wx'});
  else assert.equal(await readFile(file,'utf8'),bytes);
  console.log(pc,forecasts.filter(r=>r.probability!==null).length,sha(bytes));
}
