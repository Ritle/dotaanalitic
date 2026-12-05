import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {collectProMaps,createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {readProMapInventory} from '../../packages/db/dist/pro-map-reader.js';
import audit from '../../docs/evidence/2026-tournament-history-coverage-audit.json' with {type:'json'};

const [runPath,outputPath]=process.argv.slice(2);
const bytes=await readFile(audit.sources.dl30.file);
assert.equal(createHash('sha256').update(bytes).digest('hex'),audit.sources.dl30.sha256);
const proofs=JSON.parse(bytes.toString().trimStart()).rows;
const run=JSON.parse(await readFile(runPath,'utf8'));
const groups=audit.results.filter(g=>g.source==='dl30'),gaps=new Set(groups.flatMap(g=>g.missing));
assert.deepEqual(run.results.map(r=>r.id).sort(),[...gaps].sort());
const db=createDatabase(process.env.DATABASE_URL);
try{
  const report=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const now=new Date().toISOString();
    const inventory=await readProMapInventory(tx,sql`m.id=ANY(${proofs.map(r=>r.mapId)}::bigint[])`,undefined,now,now);
    assert(inventory);
    const players=[];
    for(const id of new Set(inventory.evidence.map(e=>e.playerId).filter(Boolean))){
      const {eligible}=collectProMaps('players',id,{cutoffAt:now,limit:20},now,
        inventory.candidates,inventory.registry,inventory.evidence);
      const added=eligible.filter(m=>gaps.has(m.matchId));
      if(added.length)players.push({playerId:id,before:eligible.length-added.length,after:eligible.length,added:added.length});
    }
    const isolatedRows=run.results.filter(r=>r.target==='isolated'&&r.status==='verified');
    const accounts=[...new Set(isolatedRows.flatMap(r=>r.slots.map(p=>p.account)))];
    const evidence=await readAccountEvidence(tx,accounts);
    const resolved=new Map(accounts.map(account=>[account,resolveIdentity(evidence.filter(e=>e.externalAccountId===account),account,null).playerId]));
    const separate=new Map();
    for(const r of isolatedRows){
      const members=r.slots.map(p=>resolved.get(p.account));
      for(const player of members)if(player&&members.filter(m=>m===player).length===1)separate.set(player,(separate.get(player)??0)+1);
    }
    const names=(await sql`SELECT id,nickname FROM players WHERE id=ANY(${[...players.map(p=>p.playerId),...separate.keys()]}::bigint[])`.execute(tx)).rows;
    for(const p of players)p.name=names.find(n=>n.id===p.playerId)?.nickname??null;
    players.sort((a,b)=>b.added-a.added||a.playerId.localeCompare(b.playerId));
    const regions=groups.map(g=>{
      const rows=run.results.filter(r=>r.stage===g.stageId),verified=rows.filter(r=>r.status==='verified');
      return {name:g.name,known:g.known,before:g.local,workingAdded:verified.filter(r=>r.target==='working').length,
        isolatedAdded:verified.filter(r=>r.target==='isolated').length,failures:rows.filter(r=>r.status!=='verified')};
    });
    const imported=run.results.filter(r=>r.status==='verified');
    return {checkedAt:now,proofSha256:audit.sources.dl30.sha256,regions,players,
      workingPlayerMapGain:players.reduce((n,p)=>n+p.added,0),
      isolatedPlayerCounts:[...separate].map(([playerId,maps])=>({playerId,name:names.find(n=>n.id===playerId)?.nickname??null,maps})).sort((a,b)=>b.maps-a.maps||a.playerId.localeCompare(b.playerId)),
      uniqueAccountsInRecoveredMaps:new Set(imported.flatMap(r=>r.slots.map(p=>p.account))).size,
      reviewedSlotMatches:imported.filter(r=>r.reviewedSlotsMatched).length,
      maps:imported.map(r=>({id:r.id,target:r.target}))};
  });
  await writeFile(outputPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.regions,report.players.slice(0,8),report.players.length,report.workingPlayerMapGain);
}finally{await db.destroy();}
