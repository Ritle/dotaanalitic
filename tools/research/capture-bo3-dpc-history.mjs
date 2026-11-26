import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

const [prefix,...extra] = process.argv.slice(2);
assert(prefix && !extra.length,'Expected a new output prefix');
const hash = value => createHash('sha256').update(value).digest('hex');
async function capture(suffix,query) {
  const path = prefix+'-'+suffix+'.json';
  try {
    const saved = JSON.parse(await readFile(path));
    assert.equal(saved.query,query);
    assert.equal(hash(saved.body),saved.sha256);
    return saved;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  const res = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});
  assert.equal(res.status,200,'OpenDota HTTP '+res.status+'; Retry-After '+res.headers.get('retry-after'));
  const body = await res.text(), data = JSON.parse(body);
  assert.equal(data.err,null);
  assert.equal(data.rows.length,data.rowCount);
  const result = {query,fetchedAt:new Date().toISOString(),sha256:hash(body),body};
  await writeFile(path,JSON.stringify(result)+'\n',{flag:'wx'});
  await delay(2200);
  return result;
}
// Fixed before collecting map rosters. Never request a winner, game score or draft.
const catalogue = await capture('catalogue',`SELECT leagueid,name,tier FROM leagues
WHERE name ~ '^DPC 2023 (EEU|WEU|CN|SEA|NA|SA) (Winter|Spring|Summer) Tour Division (I|II) '
AND tier IN ('premium','professional') ORDER BY leagueid`);
const leagues = JSON.parse(catalogue.body).rows;
const batches = [];
for (const season of ['Winter','Spring','Summer']) {
  const group = leagues.filter(l => l.name.includes(' '+season+' Tour '));
  assert.equal(group.length,12);
  for (const region of ['EEU','WEU','CN','SEA','NA','SA']) {
    for (const division of ['I','II']) assert.equal(group.filter(l =>
      l.name.startsWith(`DPC 2023 ${region} ${season} Tour Division ${division} `)).length,1);
  }
  const ids = group.map(l => l.leagueid);
  assert(ids.every(i => Number.isSafeInteger(i) && i > 0));
  const query = `SELECT m.match_id::text,m.leagueid,m.series_id::text,m.start_time,m.duration,
  m.radiant_team_id,m.dire_team_id,count(*) over()::int AS total,
  (SELECT json_agg(json_build_object('player_slot',p.player_slot,'account_id',p.account_id::text)
    ORDER BY p.player_slot) FROM player_matches p WHERE p.match_id=m.match_id) AS slots
  FROM matches m WHERE m.leagueid IN (${ids.join(',')}) ORDER BY m.match_id`;
  const receipt = await capture(season,query);
  const {rows} = JSON.parse(receipt.body);
  assert(rows.length && rows.every(m => m.total === rows.length),'Incomplete map register');
  assert(ids.every(id => rows.some(m => m.leagueid === id)),'Empty regional league');
  console.log(season,rows.length);
  batches.push(receipt);
}
await writeFile(prefix+'.json',JSON.stringify({format:'bo3-dpc-history-receipts-v1',catalogue,batches})+'\n',{flag:'wx'});
