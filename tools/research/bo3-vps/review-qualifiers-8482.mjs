import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity} from '../../../packages/db/dist/index.js';
import {pinned,sha} from '../research-inputs.mjs';
import {loadInventory,inventorySha} from '../bo3-fresh-paired-source.mjs';
import {deriveGate} from '../bo3-fresh-paired-screen.mjs';

const query=`SELECT m.leagueid::text AS league,m.series_id::text AS series,m.match_id::text AS map,
  m.start_time AS start,m.series_type AS format,m.lobby_type AS lobby,
  m.radiant_team_id::text AS radiant,m.dire_team_id::text AS dire,
  ARRAY(SELECT json_build_array(p.player_slot,p.account_id::text) FROM player_matches p
    WHERE p.match_id=m.match_id ORDER BY p.player_slot) AS slots
  FROM matches m WHERE m.series_id IN (1116176,1115950,1115714,1115384,1114331,1113140)
  ORDER BY m.series_id,m.match_id`;
const positive=x=>typeof x==='string' && /^[1-9]\d{0,18}$/.test(x);
export function verifyGroup(group,rows,editionRows,inventory) {
  const {sourceSeriesId:series,observedIds,leagueId}=group;
  assert([2,3].includes(observedIds.length) && new Set(observedIds).size===observedIds.length);
  for(const set of [rows,editionRows]) {
    assert.deepEqual(set.map(r=>r.map??r.id).sort(),[...observedIds].sort(),'series membership changed');
  }
  const pair=[rows[0].radiant,rows[0].dire].sort();
  assert(pair.every(positive) && pair[0]!==pair[1]);
  for(const r of rows) {
    const old=editionRows.find(m=>m.id===r.map),prior=inventory.find(m=>m.id===r.map);
    assert(r.series===series && r.league===leagueId && r.lobby===1 && r.format===1);
    assert.deepEqual([r.radiant,r.dire].sort(),pair);
    assert.deepEqual([old.series,old.league,old.start_time,old.radiant,old.dire],
      [series,leagueId,r.start,r.radiant,r.dire]);
    assert.deepEqual(r.slots.map(p=>p[0]),[0,1,2,3,4,128,129,130,131,132]);
    const accounts=r.slots.map(p=>p[1]);
    assert(accounts.every(x=>positive(x) && BigInt(x)<=4294967295n) && new Set(accounts).size===10);
    assert.equal(prior.league,leagueId);
    assert.deepEqual(accounts,prior.accounts,'account order changed');
  }
}

export function historyUse(ids,gate,used) {
  const held=gate.held.filter(r=>ids.includes(r.id));
  const replayed=ids.filter(id=>used.has(id));
  if(held.length) {
    assert(held.length===ids.length && !replayed.length && ids.every(id=>!gate.allowed.includes(id) &&
      held.some(row=>row.id===id && row.reasons.length>0)),'partial or violated hold');
    return {replayed,holdReasons:[...new Set(held.flatMap(h=>h.reasons))].sort()};
  }
  assert(ids.every(id=>gate.allowed.includes(id)),'unreviewed map');
  return {replayed,holdReasons:[]};
}

async function review(receiptPath,gatePath) {
  const receipt=JSON.parse(await readFile(receiptPath));
  const {shortlist,cutoff}=JSON.parse(await readFile('docs/evidence/s3-09-history-8482.json'));
  assert.equal(sha(JSON.stringify(shortlist)),'2c866f3a72141aa983782ea1ae4fcf49a8836e4fd60e553606c563848aca62f4');
  assert.equal(receipt.query,query);
  assert.equal(sha(receipt.body),receipt.sha256);
  assert(Date.parse(receipt.fetchedAt)>=Date.parse(cutoff) && Date.parse(receipt.fetchedAt)<=Date.now());
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(err===null && rowCount===rows.length && rows.length===shortlist.flatMap(g=>g.observedIds).length);
  const inventory=await loadInventory();
  const replay=await pinned('docs/evidence/s3-09-bo3-fresh-paired-replay.json',
    'c5241e3102c5a012d8f95482513b72d3dba9d095402a9501d057865e427f3910');
  assert.equal(replay.inventorySha,inventorySha);
  const gate=await pinned(gatePath,replay.gateSha);
  const historical=await deriveGate(gate.inputs,inventory);
  assert.deepEqual(historical,{allowed:gate.allowed,held:gate.held});
  const catalogue=JSON.parse(gate.inputs.editions.body).rows;
  const used=new Set(replay.rows.flatMap(r=>r.added));
  const groups=shortlist.map(g=>{
    const maps=rows.filter(m=>m.series===g.sourceSeriesId);
    verifyGroup(g,maps,catalogue.filter(m=>m.series===g.sourceSeriesId),inventory.maps);
    return {...g,...historyUse(g.observedIds,historical,used)};
  });
  const accounts=[...new Set(rows.flatMap(r=>r.slots.map(p=>p[1])))].sort();
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const proofs=await readAccountEvidence(db,accounts);
    const owners=new Map(accounts.map(a=>[a,resolveIdentity(proofs,a,null)]));
    for(const g of groups) {
      g.verifiedPerMap=g.observedIds.map(id=>{
        const players=rows.find(m=>m.map===id).slots.map(p=>owners.get(p[1]).playerId).filter(Boolean);
        assert.equal(players.length,new Set(players).size,'duplicate player');
        return players.length;
      });
    }
    const unresolved=accounts.filter(a=>!owners.get(a).playerId).map(account=>({account,status:owners.get(account).status}));
    return {purpose:'historical_review_only',checkedAt:new Date().toISOString(),query,sourceSha:receipt.sha256,
      fetchedAt:receipt.fetchedAt,inventorySha,gateSha:replay.gateSha,accounts:accounts.length,unresolved,groups};
  } finally {await db.destroy();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length,4);
  console.log(JSON.stringify(await review(process.argv[2],process.argv[3]),null,2));
}
