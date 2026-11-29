import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {inventorySha, loadInventory, sourceQuery, verifyPage} from './bo3-fresh-paired-source.mjs';
import {checkPandaClocks, periods} from './bo3-fresh-panda-clocks.mjs';
import {exposureSnapshot, fromKeys, sharedExposure} from './shared-exposure.mjs';
import {pinned, sha} from './bo3-premier-details.mjs';

const positive = id => typeof id === 'string' && /^[1-9]\d*$/.test(id);
const sorted = ids => [...ids].sort();
export const editionScopeSources = {
  candidates: ['docs/evidence/s3-09-bo3-2026-candidates.json','c3ac114260db137598e7af0578acec97080dc5c55961dcf7db4264de7d483904'],
  prior: ['docs/evidence/s3-09-bo3-2024-screen.json','76dcd42fff716ddc0ea5a42bda7904dda3901615275f1f76349d392cc5131703'],
  historical: ['tools/research/bo3-historical-v2-policy.json','9a02b94044efb99da922f613c6302bd126f680aed012f186343da597c103c67d'],
  holds: ['tools/research/series-historical-exposure-holds.json','c6415d9e2848a100dfee713e65b98f3708ce780ee227c9375afca38a4671aabe']
};
export async function reservedEditions() {
  const [candidates,prior,historical,holds] = await Promise.all(Object.values(editionScopeSources).map(pin=>pinned(...pin)));
  return new Set([...candidates.editions,...prior.editions,...holds.holds].map(e=>e.leagueId).concat(historical.primaryEditions));
}

export function screenMaps(maps, members, editionMaps, registry, editions, pandaHeld) {
  const groups = Object.groupBy(members, m => m.series);
  const byId = new Map(members.map(m => [m.id,m]));
  const details = new Map(editionMaps.map(m => [m.id,m]));
  const protectedMaps = new Set(registry.mapIds), protectedSeries = new Set(registry.openDotaSeriesIds);
  const unknown = editionMaps.filter(m => !positive(m.series) && protectedMaps.has(m.id));
  const allowed = [], held = [];
  for (const map of maps) {
    const row = byId.get(map.id), detail = details.get(map.id);
    const reasons = [];
    if (editions.has(map.league)) reasons.push('RESERVED_EDITION');
    if (!row || !positive(row.series)) reasons.push('MISSING_SERIES');
    if (row && detail) {
      assert.equal(row.league,map.league);
      assert.equal(detail.series,row.series);
      assert.equal(row.start_time + row.duration,map.end);
      assert.equal(detail.start_time,row.start_time);
      assert.equal(detail.duration,row.duration);
      const siblings = groups[row.series];
      if (positive(row.series)) {
        assert(siblings.every(m => m.league === row.league && details.has(m.id)), 'inconsistent series membership');
        assert.deepEqual(sorted(siblings.map(m=>m.id)),sorted(editionMaps.filter(m=>m.series===row.series).map(m=>m.id)));
        if (protectedSeries.has(row.series)) reasons.push('REGISTERED_SERIES');
        if (siblings.some(m => protectedMaps.has(m.id))) reasons.push('REGISTERED_MEMBER');
        if (pandaHeld.includes(row.series)) reasons.push('PANDASCORE_CLOCK_OVERLAP');
        const pair = m => [m.radiant,m.dire].sort().join('/');
        if (unknown.some(m => m.league === row.league && (!positive(m.radiant) || !positive(m.dire) ||
            siblings.some(s => pair(details.get(s.id)) === pair(m))))) reasons.push('UNBOUND_REGISTERED_MEMBER');
      }
    } else reasons.push('MISSING_METADATA');
    if (protectedMaps.has(map.id)) reasons.push('REGISTERED_MAP');
    if (reasons.length) held.push({id:map.id,reasons});
    else allowed.push(map.id);
  }
  return {allowed,held};
}
export async function deriveGate(inputs, inventory) {
  const {registry,membership,editions,clocks} = inputs;
  assert(registry.revisions.length > 0);
  const ids = inventory.maps.map(m => m.id);
  const rows = verifyPage(membership,sourceQuery('membership',ids));
  const catalogue = verifyPage(editions,sourceQuery('editions',[...new Set(inventory.maps.map(m => m.league))]));
  const count = async params => {
    const receipt = clocks.receipts[JSON.stringify(params)];
    assert(receipt && Number.isSafeInteger(receipt.total) && receipt.total >= 0);
    assert.deepEqual(params,receipt.params);
    return receipt.total;
  };
  const panda = registry.inventory.pandaScoreMeetingIds;
  for(let i=0;i<panda.length;i+=80) {
    const batch=panda.slice(i,i+80);
    assert.equal(await count({'filter[id]':batch.join(','),per_page:'1'}),batch.length);
  }
  const pandaHeld = await checkPandaClocks(panda,periods(rows),count);
  assert.deepEqual(pandaHeld,clocks.held);
  return screenMaps(inventory.maps,rows,catalogue,registry.inventory,await reservedEditions(),pandaHeld);
}
async function exposure(gate) {
  const members = JSON.parse(gate.inputs.membership.body).rows;
  const accepted = new Set(gate.allowed);
  const keys = members.filter(m=>accepted.has(m.id)).map(m=>JSON.stringify(['opendota',m.series]));
  return exposureSnapshot('series-review',{pairedScreen:sha(JSON.stringify(gate)),inventory:inventorySha},fromKeys(gate.allowed,keys));
}
export async function verifyCurrentGate(gate,inventory) {
  assert.equal(gate.inventorySha,inventorySha);
  const selected = await deriveGate(gate.inputs,inventory);
  assert.deepEqual(selected,{allowed:gate.allowed,held:gate.held});
  const snapshot = await exposure(gate);
  const current = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  assert.deepEqual(sorted(current.revisions), sorted([...gate.inputs.registry.revisions,sha(snapshot)]),'registration changed before outcome read');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode,...args] = process.argv.slice(2);
  const inventory = await loadInventory();
  if (mode === 'screen') {
    assert.equal(args.length,5);
    const [registry,membership,editions,clocks] = await Promise.all(args.slice(0,4).map(async p => JSON.parse(await readFile(p))));
    const inputs = {registry,membership,editions,clocks};
    const selection = await deriveGate(inputs,inventory);
    const gate = {format:'bo3-fresh-history-gate-v1',inventorySha,inputs,...selection};
    const bytes = JSON.stringify(gate)+'\n';
    await writeFile(args[4],bytes,{flag:'wx'});
    console.log({sha256:sha(bytes),allowed:gate.allowed.length,held:gate.held.length});
  } else {
    assert.equal(mode,'reserve');
    const gate = await pinned(args[0],args[1]);
    assert.deepEqual(await deriveGate(gate.inputs,inventory),{allowed:gate.allowed,held:gate.held});
    const text = await exposure(gate), digest = sha(text);
    const db = new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL});
    await db.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const {rows} = await db.query('SELECT sha256,snapshot_text FROM research_exposure_snapshots WHERE sha256 <> $1 ORDER BY sha256',[digest]);
      assert.deepEqual(rows.map(r=>r.sha256), sorted(gate.inputs.registry.revisions),'registry changed, repeat screening');
      const originals = rows.map(r=>{
        assert.equal(sha(r.snapshot_text),r.sha256);
        return JSON.parse(r.snapshot_text).inventory;
      });
      for(const [field,ids] of Object.entries(gate.inputs.registry.inventory)) {
        assert.deepEqual(sorted(new Set(originals.flatMap(s=>s[field]))),ids,'registry ID mismatch: '+field);
      }
      await db.query('INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2) ON CONFLICT DO NOTHING',[digest,text]);
      await db.query('COMMIT');
      console.log({reserved:digest,maps:gate.allowed.length});
    } finally {await db.end();}
  }
}
