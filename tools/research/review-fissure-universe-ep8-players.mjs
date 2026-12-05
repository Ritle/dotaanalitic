import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {readQualifierStratz,verifyQualifierMap} from '../../apps/worker/dist/qualifier-sources.js';

const [reportPath,stagesPath]=process.argv.slice(2);
assert(reportPath&&stagesPath&&process.argv.length===4,'Expected new report and player catalogue paths');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const inventoryBytes=await readFile('docs/evidence/fissure-universe-ep8-stage-review.json');
const inventory=JSON.parse(inventoryBytes);
const openDotaPath='.tools/fissure-universe-ep8-opendota.json';
const openDotaBytes=await readFile(openDotaPath);
const openDotaSha=sha(openDotaBytes);
assert.equal(openDotaSha,inventory.sources[openDotaPath],'Unexpected OpenDota archive');
const slots=new Map();
for(const row of JSON.parse(openDotaBytes).rows){
  const players=slots.get(row.match_id)??[];
  players.push(row);
  slots.set(row.match_id,players);
}
const targets=inventory.maps.filter(map=>map.missingLocally);
assert.equal(targets.length,inventory.missingLocallyCount);
assert.equal(new Set(targets.map(map=>map.matchId)).size,targets.length);
const directory='.tools/fissure-universe-ep8-stratz';
await mkdir(directory,{recursive:true});

async function observation(db,id){
  const path=directory+'/'+id+'.json';
  try {
    return JSON.parse(await readFile(path,'utf8'));
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
  }
  assert(db,'Set DATABASE_URL for uncached STRATZ requests');
  const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
  assert(token,'Set STRATZ_API_TOKEN for uncached requests');
  for(let attempt=0;;attempt++){
    try {
      const receipt=await readQualifierStratz(db,token,id);
      await writeFile(path,JSON.stringify(receipt),{flag:'wx',mode:0o600});
      return receipt;
    } catch(error) {
      if(error.reason==='missing_source'){
        const receipt={issue:error.reason,fetchedAt:new Date().toISOString()};
        await writeFile(path,JSON.stringify(receipt),{flag:'wx',mode:0o600});
        return receipt;
      }
      if(error.reason!=='rate_limited'||attempt>=5||error.retryAfterMs>65000)throw error;
      await delay(Math.max(1000,error.retryAfterMs+150));
    }
  }
}

const maps=[];
const confirmed=new Map();
const db=process.env.DATABASE_URL?createDatabase(process.env.DATABASE_URL):null;
try {
  for(const target of targets){
    const id=target.matchId,players=slots.get(id);
    assert.equal(players?.length,10,'Missing OpenDota slots '+id);
    const [first]=players;
    assert.equal(first.duration,target.durationSeconds);
    assert.equal(first.series_id,target.seriesId);
    assert.equal(String(first.radiant_win?first.radiant_team_id:first.dire_team_id),target.valveWinnerId);
    const od={match_id:id,leagueid:inventory.leagueId,start_time:Number(first.start_time),
      duration:first.duration,radiant_team_id:String(first.radiant_team_id),dire_team_id:String(first.dire_team_id),
      radiant_win:first.radiant_win,players};
    const native=await observation(db,id);
    const proof={matchId:id,stageId:target.stageId,stratzSha256:native.sha??null,
      stratzFetchedAt:native.fetchedAt,status:native.issue??'verified'};
    maps.push(proof);
    if(native.issue)continue;
    try {
      const result=verifyQualifierMap(od,native.map,inventory.leagueId,id,new Date(0),
        new Date(native.fetchedAt),native.fetchedAt);
      assert(result.radiant.accounts?.length===5&&result.dire.accounts?.length===5);
      const stage=confirmed.get(target.stageId)??[];
      stage.push({matchId:id,startedAt:result.startedAt,endedAt:result.endedAt,
        accounts:[...result.radiant.accounts,...result.dire.accounts]});
      confirmed.set(target.stageId,stage);
    } catch(error) {
      proof.status=error.reason??'incomplete_or_conflicting_slots';
    }
  }
} finally {
  await db?.destroy();
}
const reviewedAt=[inventory.checkedAt,...maps.map(map=>map.stratzFetchedAt)].sort().at(-1);
const report={editionId:inventory.editionId,leagueId:inventory.leagueId,reviewedAt,
  sourceInventorySha256:sha(inventoryBytes),openDotaSha256:openDotaSha,maps};
const stages=inventory.stages.flatMap(stage=>{
  const stageMaps=confirmed.get(stage.stageId);
  return stageMaps?.length?[{tournamentId:stage.stageId,externalLeagueId:inventory.leagueId,
    stage:'FISSURE Universe Episode 8 \u00b7 '+stage.name,reviewedAt,
    revision:sha(JSON.stringify([report,stage.stageId,stageMaps])),maps:stageMaps}]:[];
});
const included=stages.flatMap(stage=>stage.maps);
await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
await writeFile(stagesPath,JSON.stringify(stages,null,2)+'\n',{flag:'wx'});
console.log({checked:maps.length,included:included.length,accounts:new Set(included.flatMap(map=>map.accounts)).size,
  issues:maps.filter(map=>map.status!=='verified').map(map=>[map.matchId,map.status])});
