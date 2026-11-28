import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './bo3-premier-details.mjs';
import {sourceQuery, verifyPage} from './bo3-fresh-paired-source.mjs';
import {deriveGate} from './bo3-fresh-paired-screen.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {exposureSnapshot, fromKeys, sharedExposure} from './shared-exposure.mjs';
import pg from 'pg';

const base = '.tools/bo5-dl28q-';
const league = '19089';
const screenPin = ['.tools/bo5-ti25-history-screen.json','6014878da0f62be7271dc3cf71c7479db070d8fda941482cc00cc740fe5234dc'];
const valvePin = ['.tools/bo5-path-sources.json','bc7b8e3b3b0f78514f96297b4190258eece00baa8a745b891bba80ed3e9445ac'];
const read = async path => JSON.parse(await readFile(path));
const save = async (path, value) => {
  const bytes = JSON.stringify(value) + '\n';
  await writeFile(path, bytes, {flag:'wx'});
  return sha(bytes);
};
async function scope() {
  const previous = await pinned(...screenPin);
  const targets = previous.remainingIdScreen.filter(row => row.leagueId === league);
  assert.deepEqual(targets.map(row => row.seriesId), ['1054258','1054474']);
  const ids = [...new Set(targets.flatMap(t => t.rows.filter(r => !r.reasons.length).map(r => r.matchId)))].sort();
  assert.equal(ids.length, 23);
  return {targets, ids};
}

async function capture(mode, ids) {
  const query = sourceQuery(mode, mode === 'editions' ? [league] : ids);
  const file = base + mode + '.json';
  try {return verifyPage(await read(file), query).length;}
  catch (e) {if (e.code !== 'ENOENT') throw e;}
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const budget = new PostgresProviderBudget(db, {rpm:Number(process.env.OPENDOTA_RPM_BUDGET ?? 45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000), monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)});
    const receipt = await requestExplorer(query, budget);
    const rows = verifyPage(receipt, query);
    await save(file, receipt);
    return rows.length;
  } finally {await db.destroy();}
}

export function provedEarlier(unknown, native, members) {
  if (!unknown.length || !members.length || !native || !Array.isArray(native.maps) ||
      !members.every(m=>Number.isSafeInteger(m.start_time) && m.start_time>0)) return false;
  const ids = members.map(m => m.id).sort();
  if (JSON.stringify(ids) !== JSON.stringify([...native.maps].sort()) ||
      native.start !== Math.min(...members.map(m => m.start_time))) return false;
  return unknown.every(m => !ids.includes(m.id) && Number.isSafeInteger(m.start_time) && m.start_time > 0 &&
    Number.isSafeInteger(m.duration) && m.duration > 0 && m.start_time + m.duration < native.start);
}

async function gate(targets, ids, inputs) {
  const members = verifyPage(inputs.membership, sourceQuery('membership', ids));
  const byId = new Map(members.map(row => [row.id, row]));
  const native = (await pinned(...valvePin)).find(row => row.leagueId === league);
  const catalogue = verifyPage(inputs.editions, sourceQuery('editions', [league]));
  const meta = new Map(catalogue.map(r => [r.id,r]));
  const maps = ids.map(id => {
    const target = targets.find(t => t.rows.some(r => r.matchId === id && !r.reasons.length));
    const series = target.rows.find(r => r.matchId === id).seriesId;
    const row = byId.get(id);
    assert(row && row.series === series && row.league === league, 'missing or mismatched member');
    const siblings = members.filter(r => r.series === series);
    const valve = native.series.find(s => s.id === series);
    assert.deepEqual(siblings.map(r => r.id).sort(), [...valve.maps].sort());
    for (const m of siblings) {
      const d = meta.get(m.id);
      assert.deepEqual([d.radiant,d.dire].sort(), [...valve.teams].sort());
      assert(Number.isSafeInteger(m.start_time) && m.start_time>0 && Number.isSafeInteger(m.duration) && m.duration > 0);
      assert(BigInt(m.start_time+m.duration)*1000000n < BigInt(target.cutoffAtUs));
    }
    return {id, league, end:row.start_time+row.duration};
  });
  const selected = await deriveGate(inputs, {maps});
  const registered = new Set(inputs.registry.inventory.mapIds);
  const unknown = catalogue.filter(r => !/^[1-9]\d*$/.test(r.series) && registered.has(r.id));
  const allowed = [...selected.allowed], held = [];
  for (const item of selected.held) {
    const series = byId.get(item.id).series;
    if (item.reasons.length === 1 && item.reasons[0] === 'UNBOUND_REGISTERED_MEMBER' &&
        provedEarlier(unknown, native.series.find(s => s.id === series), members.filter(m => m.series === series))) {
      allowed.push(item.id);
    } else held.push(item);
  }
  return {format:'bo5-dl28-qualifier-gate-v2', inputs, initial: selected, earlierUnbound:unknown,
    allowed:allowed.sort(), held};
}

async function registration(g) {
  const ids = new Set(g.allowed);
  assert(ids.size > 0);
  const series = JSON.parse(g.inputs.membership.body).rows.filter(r=>ids.has(r.id)).map(r=>JSON.stringify(['opendota',r.series]));
  return exposureSnapshot('series-review',{bo5QualifierGate:sha(JSON.stringify(g))},fromKeys(g.allowed, series));
}

export async function reserve(g, snapshot) {
  const db = new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL});
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const {rows} = await db.query('SELECT sha256,snapshot_text FROM research_exposure_snapshots WHERE sha256 <> $1 ORDER BY sha256', [sha(snapshot)]);
    assert.deepEqual(rows.map(r=>r.sha256), [...g.inputs.registry.revisions].sort(), 'registry changed');
    const snapshots = rows.map(r => {assert.equal(sha(r.snapshot_text), r.sha256); return JSON.parse(r.snapshot_text).inventory;});
    for (const [key, ids] of Object.entries(g.inputs.registry.inventory)) {
      assert.deepEqual([...new Set(snapshots.flatMap(s => s[key]))].sort(), [...ids].sort());
    }
    await db.query('INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2) ON CONFLICT (sha256) DO NOTHING',[sha(snapshot),snapshot]);
    await db.query('COMMIT');
  } finally {await db.end();}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, digest] = process.argv.slice(2), {ids, targets} = await scope();
  if (['membership','editions'].includes(mode)) console.log(mode, await capture(mode, ids));
  else if (mode === 'gate') {
    const inputs = {};
    for (const name of ['registry','membership','editions','clocks']) inputs[name] = await read(base + name + '.json');
    const result = await gate(targets, ids, inputs);
    console.log(JSON.stringify({sha256:await save(file,result), allowed:result.allowed.length,held:result.held.length}));
  } else {
    assert(['verify','reserve','outcomes'].includes(mode));
    const g = await pinned(file,digest);
    assert.deepEqual(await gate(targets,ids,g.inputs), g);
    const snapshot = await registration(g);
    if (mode === 'verify') console.log({maps:g.allowed.length,registration:sha(snapshot)});
    else if (mode === 'reserve') {await reserve(g,snapshot); console.log(sha(snapshot));}
    else {
      const current = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
      assert.deepEqual(current.revisions,[...g.inputs.registry.revisions,sha(snapshot)].sort(), 'registry changed after reservation');
      console.log('rows', await capture('outcomes',g.allowed));
    }
  }
}
