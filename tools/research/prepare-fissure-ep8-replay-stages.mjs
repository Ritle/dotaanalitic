import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';

const [reportPath,stagesPath]=process.argv.slice(2);
assert(reportPath&&stagesPath&&process.argv.length===4,'Expected new replay report and catalogue paths');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=async path=>JSON.parse(await readFile(path));
const inventoryBytes=await readFile('docs/evidence/fissure-universe-ep8-stage-review.json');
const inventory=JSON.parse(inventoryBytes),inventorySha=sha(inventoryBytes);
const stratzReport=await read('docs/evidence/fissure-universe-ep8-players.json');
assert.equal(stratzReport.sourceInventorySha256,inventorySha);
const bulkPath='.tools/fissure-universe-ep8-opendota.json';
const bulkBytes=await readFile(bulkPath);
assert.equal(sha(bulkBytes),inventory.sources[bulkPath]);
const bulkRows=JSON.parse(bulkBytes).rows;
const maps=[];
for(const target of stratzReport.maps.filter(map=>map.status==='missing_source')){
  const id=target.matchId;
  const proof=await read('.tools/fissure-ep8-review-'+id+'.json');
  const map=inventory.maps.find(row=>row.matchId===id);
  assert(map?.missingLocally&&map.stageId===target.stageId);
  assert.equal(proof.matchId,id);
  assert.equal(proof.inventorySha256,inventorySha);
  assert.equal(proof.stageId,map.stageId);
  assert.equal(proof.openDotaSha256,sha(await readFile('.tools/fissure-ep8-replay-'+id+'-od.json')));
  const rows=bulkRows.filter(row=>row.match_id===id);
  assert.equal(rows.length,10);
  assert.deepEqual(proof.slots,rows.map(row=>({slot:row.player_slot,accountId:row.account_id,heroId:row.hero_id})));
  assert.equal(Date.parse(proof.startedAt)/1000,Number(rows[0].start_time));
  assert.equal(Date.parse(proof.endedAt)-Date.parse(proof.startedAt),map.durationSeconds*1000);
  assert(Number.isSafeInteger(proof.postGameTick)&&proof.postGameTick>0&&proof.reviewedAt>=inventory.checkedAt);
  maps.push(proof);
}
const reviewedAt=maps.map(map=>map.reviewedAt).sort().at(-1);
const report={editionId:inventory.editionId,leagueId:inventory.leagueId,reviewedAt,maps};
const stages=inventory.stages.flatMap(stage=>{
  const stageMaps=maps.filter(map=>map.stageId===stage.stageId);
  return stageMaps.length?[{tournamentId:stage.stageId,externalLeagueId:inventory.leagueId,
    stage:'FISSURE Universe Episode 8 \u00b7 '+stage.name,reviewedAt,
    revision:sha(JSON.stringify([stage.stageId,stageMaps])),maps:stageMaps.map(map=>({
      matchId:map.matchId,startedAt:map.startedAt,endedAt:map.endedAt,accounts:map.slots.map(slot=>slot.accountId),
    }))}]:[];
});
await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
await writeFile(stagesPath,JSON.stringify(stages,null,2)+'\n',{flag:'wx'});
console.log({checked:maps.length,matches:maps.map(map=>map.matchId)});
