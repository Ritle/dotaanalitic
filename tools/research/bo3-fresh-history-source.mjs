import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {requestExplorer} from './clock-source-http.mjs';
export {requestExplorer};
import {captureWindows,loadTargets} from './bo3-fresh-history-scope.mjs';
import {sha} from './bo3-premier-details.mjs';

const id=s=>typeof s==='string' && /^[1-9]\d*$/.test(s);
const pageSize=400;
export function queryFor(w,excluded,after) {
  assert(w.accounts.length && w.accounts.every(id) && excluded.length && excluded.every(id));
  assert(Number.isSafeInteger(w.from) && Number.isSafeInteger(w.until) && w.until>w.from);
  assert(after==='0' || id(after));
  // No winners are projected. Pagination includes incomplete ten-slot records so
  // that missing source data can be distinguished from an empty final page.
  return `SELECT m.match_id::text AS id,m.leagueid::text AS league,m.start_time,m.duration,l.tier,
    m.radiant_team_id::text AS radiant,m.dire_team_id::text AS dire,
    (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
      FROM player_matches p WHERE p.match_id=m.match_id) AS players
    FROM matches m JOIN leagues l ON l.leagueid=m.leagueid
    WHERE l.tier IN ('professional','premium') AND m.lobby_type=1 AND m.duration>0
      AND m.radiant_win IS NOT NULL AND m.start_time+m.duration>=${w.from}
      AND m.start_time<${w.until} AND m.start_time+m.duration<${w.until}
      AND m.leagueid NOT IN (${excluded.join(',')}) AND m.match_id>${after}
      AND EXISTS (SELECT 1 FROM player_matches a WHERE a.match_id=m.match_id AND a.account_id IN (${w.accounts.join(',')}))
    ORDER BY m.match_id LIMIT ${pageSize}`;
}
function checkPage(receipt,query,w,after) {
  assert.equal(receipt.query,query);assert.equal(sha(receipt.body),receipt.sha256);
  const data=JSON.parse(receipt.body);
  assert.equal(data.err,null);
  assert(Array.isArray(data.rows) && data.rows.length<=pageSize && data.rowCount===data.rows.length);
  assert(Number.isFinite(Date.parse(receipt.fetchedAt)));
  let prev=BigInt(after);
  for(const row of data.rows) {
    assert(id(row.id) && BigInt(row.id)>prev);prev=BigInt(row.id);
    assert(row.start_time+row.duration>=w.from && row.start_time+row.duration<w.until);
    assert(Array.isArray(row.players) && row.players.some(p=>w.accounts.includes(p[1])));
  }
  return data.rows;
}
export async function readExplorer(targets,source,budget=null) {
  const windows=captureWindows(targets),excluded=windows.map(w=>w.edition).sort(),pages=[];
  for(const w of windows) {
    let after='0';
    for(let page=0;page<30;page++) {
      const query=queryFor(w,excluded,after),key=sha(query);
      let receipt;
      if(typeof source==='string') {
        const path=join(source,key+'.json');
        try {receipt=JSON.parse(await readFile(path));}
        catch(error) {
          if(error.code!=='ENOENT' || !budget) throw error;
          receipt=await requestExplorer(query,budget);
          checkPage(receipt,query,w,after);
          await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
          await delay(1400);
        }
      } else {
        receipt=source[key];assert(receipt,'missing frozen Explorer page '+key);
      }
      const rows=checkPage(receipt,query,w,after);
      pages.push({edition:w.edition,sha256:receipt.sha256,querySha256:sha(query),fetchedAt:receipt.fetchedAt,rows});
      if(rows.length<pageSize) break;
      assert(page<29,'source pagination incomplete');
      after=rows.at(-1).id;
    }
  }
  return pages;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir]=process.argv.slice(2);assert(dir);
  const targets=await loadTargets();
  await mkdir(dir,{recursive:true});
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    const pages=await readExplorer(targets,dir,budget);
    console.log(pages.map(p=>[p.edition,p.rows.length]));
  } finally {await db.destroy();}
}
