import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {requestExplorer} from './clock-source-http.mjs';
import {pinned, sha} from './research-inputs.mjs';

const mode = process.argv[2];
assert(['capture','verify'].includes(mode));
const study = await pinned('docs/evidence/s3-09-bo3-wallachia-extra-practice.json',
  'e4acbea74d522093d90ef5293ff446ed6c421557ce8c206ce69c63d303502620');
const panel = await pinned('docs/evidence/s3-09-bo3-patch-practice.json',
  'bff8faf08b5d8223227e982a8d83436bddd112f6076a1c7241768b8f79a78e94');
const targets = study.rows.filter(row => row.period === 'after' && row.periodMinimum === 0)
  .map(row => ({series:row.series, firstMap:row.firstMap, cutoff:Date.parse(panel.rows.find(r => r.firstMap === row.firstMap).cutoffUtc)/1000,
    accounts:row.inPeriod.flat().filter(player => player.maps === 0).map(player => player.accountId)}));
const accounts = [...new Set(targets.flatMap(target => target.accounts))].sort();
assert.equal(targets.length,6);
assert.equal(accounts.length,50);
assert(accounts.every(id => /^[1-9]\d*$/.test(id)));
const start = Date.parse(study.publishedUtc)/1000;
const end = Math.max(...targets.map(t => t.cutoff));
assert(Number.isSafeInteger(start) && targets.every(t => Number.isSafeInteger(t.cutoff) && start<t.cutoff));
const query = `SELECT m.match_id::text AS id, m.leagueid::text AS league, l.tier,
 m.start_time, m.duration, p.account_id::text AS account
 FROM matches m JOIN player_matches p ON p.match_id=m.match_id
 LEFT JOIN leagues l ON l.leagueid=m.leagueid
 WHERE m.start_time > ${start} AND m.start_time <= ${end} AND m.duration > 0
 AND m.lobby_type=1 AND m.leagueid>0 AND p.account_id IN (${accounts.join(',')})
 ORDER BY m.match_id,p.account_id LIMIT 10000`;
const file = 'docs/evidence/s3-09-wallachia-other-league-search.json';
let receipt;
if (mode === 'capture') {
  const uri = new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1'].includes(uri.hostname));
  assert(['/dota_analytics','/dota_analytics_current'].includes(uri.pathname));
  const db = createDatabase(uri.href);
  try {
    receipt = await requestExplorer(query,new PostgresProviderBudget(db,{
      rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45), daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),
      monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)}));
  } finally { await db.destroy(); }
} else receipt = JSON.parse(await readFile(file)).receipt;
assert.equal(receipt.query,query);
assert.equal(sha(receipt.body),receipt.sha256);
const response = JSON.parse(receipt.body);
assert.equal(response.err,null);
assert.equal(response.rowCount,response.rows.length);
assert(response.rowCount < 10000);
const result = targets.map(target => {
  const controls = response.rows.filter(row => row.id === target.firstMap && row.league === '18358' && row.start_time === target.cutoff);
  assert(target.accounts.every(id => controls.some(row => row.account === id)), 'missing positive control');
  const candidates = response.rows.filter(row => row.league !== '18358' && target.accounts.includes(row.account)
    && row.start_time+row.duration < target.cutoff);
  return {...target,candidates};
});
const bytes = JSON.stringify({source:'OpenDota Explorer',scope:'published-to-individual-series-cutoff',receipt,result},null,2)+'\n';
if (mode === 'capture') await writeFile(file,bytes,{flag:'wx'});
else assert.equal(await readFile(file,'utf8'),bytes);
console.log({accounts:accounts.length, controls:targets.length, returned:response.rowCount, candidates:result.flatMap(r=>r.candidates)});
