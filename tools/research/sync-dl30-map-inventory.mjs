import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import scope from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

export function projectInventory(index){
  assert.equal(index.format,'dl30-valve-results-index-v1');
  assert.match(index.graph.sha256,/^[a-f0-9]{64}$/);
  assert(Number.isFinite(Date.parse(index.graph.fetchedAt)) && Date.parse(index.graph.fetchedAt)<=Date.now());
  const teams=new Map(Object.entries(scope.teams).map(([provider,native])=>[native,provider]));
  const rows=[],seen=new Set();
  for(const node of index.nodes.filter(n=>n.complete)){
    assert(node.teams.length===2 && new Set(node.teams).size===2 && node.teams.every(id=>teams.has(id)));
    assert(node.matches.length===2 || node.matches.length===3);
    for(const {id} of node.matches){
      assert(typeof id==='string' && /^[1-9]\d{0,18}$/.test(id) && !seen.has(id),'invalid_or_duplicate_map');
      seen.add(id);
      for(const team of node.teams)rows.push({team:teams.get(team),map:id});
    }
  }
  return rows;
}

export async function syncInventory(db,index){
  const rows=projectInventory(index);
  return db.transaction().execute(async tx=>{
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'map-inventory:'+scope.stage},0))`.execute(tx);
    const previous=await sql`SELECT team_id AS team,match_id AS map FROM tournament_map_inventory
      WHERE tournament_id=${scope.stage} AND source_sha256=${index.graph.sha256}`.execute(tx);
    if(previous.rows.length){
      const keys=entries=>entries.map(r=>r.team+'/'+r.map).sort();
      assert.deepEqual(keys(previous.rows),keys(rows),'snapshot_membership_changed');
      return {maps:rows.length/2,insertedTeamRows:0};
    }
    const saved=await sql`INSERT INTO tournament_map_inventory(tournament_id,team_id,match_id,source_sha256,observed_at)
      SELECT ${scope.stage},team,map,${index.graph.sha256},${index.graph.fetchedAt}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(team bigint,map bigint)
    ON CONFLICT DO NOTHING`.execute(tx);
    return {maps:rows.length/2,insertedTeamRows:Number(saved.numAffectedRows)};
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const index=JSON.parse(await readFile(process.argv[2],'utf8'));
  const db=createDatabase(process.env.DATABASE_URL);
  try{
    console.log(JSON.stringify(await syncInventory(db,index)));
  }finally{await db.destroy();}
}
