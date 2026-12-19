import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {catalogueSnapshot} from '../../../../apps/api/dist/modules/upcoming/shared-catalogue.js';
import {decodePublication} from '../../dl30-pc2-lineups.mjs';
import {loadMonitorHistory} from '../../bo3-monitor-input.mjs';
import {buildReport,latest} from '../accounts.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const socket=name=>'postgresql://dota-bo3-accounts@localhost/'+name+'?host=/var/run/postgresql';
const options={connectionTimeoutMillis:5000,statement_timeout:12000};
const valid=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);

export function decodeSources(rows,cutoff) {
  const cat=rows.find(r=>r.kind==='catalogue'),peer=rows.find(r=>r.kind==='peer');
  assert(cat&&peer&&rows.length===2,'missing_sources');
  assert(sha(cat.index)===cat.indexSha && Date.parse(cat.publishedAt)<Date.parse(cutoff));
  const entry=JSON.parse(cat.index);
  assert(entry.format==='shared-research-report-v1'&&entry.reportFormat==='shared-team-player-catalogue-v1'&&
    /^dota-team-player-catalogue-[a-zA-Z0-9._-]+\.json$/.test(entry.name)&&sha(cat.body)===entry.sha256);
  const catalogue={sha256:entry.sha256,publishedAt:cat.publishedAt,data:catalogueSnapshot.parse(JSON.parse(cat.body))};
  return {catalogue,publication:decodePublication(peer,cutoff)};
}

async function sources(cutoff) {
  const db=new pg.Client({...options,connectionString:socket('dota_registry'),options:'-c default_transaction_read_only=on'});
  try {
    await db.connect();
    const {rows}=await db.query(`SELECT DISTINCT ON (kind) * FROM bo3_accounts.sources
      WHERE published<$1 ORDER BY kind,published DESC,"indexSha"`,[cutoff]);
    const {catalogue,publication}=decodeSources(rows,cutoff);
    return {refs:[catalogue.sha256,publication.sha256],async render(rows,page){
      const input=JSON.parse(await readFile('directory.json'));
      assert(input.format==='bo3-lookup-v1'&&Date.parse(input.fetchedAt)<Date.parse(cutoff)&&
        Date.parse(cutoff)>Date.parse('2026-12-10T00:00:00Z')&&valid(input.openDota));
      const frame=await loadMonitorHistory({BO3_MONITOR_HISTORY_FILE:'history.gz'});
      return buildReport(rows,{...input,page,cutoff,catalogue,publication,frame});
    }};
  } finally {await db.end();}
}

export function signature(rows,release,refs) {
  assert(valid(release)&&refs.every(valid));
  return sha(JSON.stringify([release,refs,rows.map(({page,cutoff,...row})=>row)]));
}

// Run in a single transaction on the operations DB. A capture can advance
// while we read the registry. Never attach an old report to a newer cycle.
export async function publish(client,release,load=sources) {
  const {rows:[lock]}=await client.query('SELECT pg_try_advisory_xact_lock(304091,311) AS held');
  if(!lock.held)return {status:'busy'};
  const {rows:[cycle]}=await client.query(`SELECT c.page_id::text AS page,p.fetched_at,
    p.fetched_at>clock_timestamp()-interval '5 minutes' AND p.fetched_at<=clock_timestamp() AS fresh,
    EXISTS(SELECT FROM bo3_watch.account_reports r WHERE r.page_id=c.page_id) AS done
    FROM bo3_watch.cycles c JOIN schedule_feed.pages p ON p.id=c.page_id ORDER BY c.page_id DESC LIMIT 1`);
  if(!cycle?.fresh)return {status:'waiting_schedule'};
  const {page}=cycle;
  if(cycle.done)return {status:'already_processed',page};
  const cutoff=cycle.fetched_at.toISOString();
  const rows=await latest(client);
  if(rows.some(r=>r.page!==page))return {status:'superseded',page};
  const source=rows.length?await load(cutoff):{refs:[]};
  const input=signature(rows,release,source.refs);
  const {rows:[prior]}=await client.query(`SELECT page_id::text AS id FROM bo3_watch.account_reports
    WHERE input_sha=$1 AND page_id<$2 AND body IS NOT NULL AND (body::jsonb->>'cutoff')::timestamptz<=$3
    ORDER BY page_id DESC LIMIT 1`,[input,page,cutoff]);
  const body=prior?null:JSON.stringify(rows.length?await source.render(rows,page):{page,cutoff,teams:[]});
  const result=await client.query(`INSERT INTO bo3_watch.account_reports
    (page_id,data_page,input_sha,release_sha,body,digest)
    SELECT $1,$2,$3,$4,$5,$6 WHERE (SELECT max(page_id) FROM bo3_watch.cycles)=$1
      AND clock_timestamp()<$7::timestamptz+interval '5 minutes'
    ON CONFLICT DO NOTHING`,[page,prior?.id??page,input,release,body,body?sha(body):null,cutoff]);
  return {status:!result.rowCount?'superseded':prior?'reused':'created',page,teams:rows.length};
}

export async function run() {
  const client=new pg.Client({...options,connectionString:socket('dota_operations_stage')});
  try {
    const release=sha(await readFile('SHA256SUMS'));
    await client.connect();
    await client.query('BEGIN');
    const result=await publish(client,release);
    await client.query('COMMIT');
    console.log(JSON.stringify({event:'bo3_accounts',...result}));
  } catch(e) {
    console.error(JSON.stringify({event:'bo3_accounts_failed',code:e.message==='missing_sources'?'missing_sources':
      /^[A-Z0-9_]{3,30}$/.test(e.code??'')?e.code:'invalid_input'}));
    process.exitCode=1;
  } finally {await client.end();}
}
