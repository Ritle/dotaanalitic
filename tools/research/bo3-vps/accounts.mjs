import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';
import pg from 'pg';
import {createDatabase,prepareReleaseHistory} from '../../../packages/db/dist/index.js';
import {ProPlayersSchema} from '../../../packages/ingestion/dist/index.js';
import {readSharedCatalogue} from '../../../apps/api/dist/modules/upcoming/shared-catalogue.js';
import {readPc2Publication} from '../dl30-pc2-lineups.mjs';
import {loadMonitorHistory} from '../bo3-monitor-input.mjs';
import {evidence,reviewPlayers,pastLineups,checkStage} from './account-evidence.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const archiveSha='a2818d2f9374a3c1ef600c150129a9210e60f3cc8789b212d63ed0e7f904cbe8';
const eplSha='498057c71d1ba5ed29362716e19a20dee847c3f142e5e8cff4e0eb20d43d09ae';

// Only the audited section of the fixed PC2 receipt, never its list of speculative IDs.
export async function previousSlots(cutoff) {
  if(Date.parse(cutoff)<=Date.parse('2026-12-10T00:00:00Z'))return [];
  const text=(await readFile(new URL('../../../docs/EPL_STRATZ_REVIEW_20261209.md',import.meta.url),'utf8')).replaceAll('\r\n','\n');
  if(sha(text)!==eplSha)return [];
  const section=text.split('## Аккаунты сыгранных карт')[1].split('## Игроки заявки')[0];
  const slots=[];
  for(const line of section.split('\n')) {
    const [,team,name,link,maps]=line.split('|').map(v=>v.trim());
    const match=link?.match(/^\[(\d+)\]\(https:\/\/stratz\.com\/players\/\1\)$/);
    if(!match)continue;
    const refs=maps.split(', ');
    assert(refs.every(ref=>/^[A-Z]{2}[1-3]$/.test(ref)));
    slots.push({team,name:/не установлен/.test(name)?null:name,account:match[1],refs});
  }
  assert.equal(slots.length,22);
  return slots;
}
const numeric=v=>typeof v==='string' && /^[1-9]\d{0,18}$/.test(v);

export async function latest(client) {
  const {rows}=await client.query(`SELECT DISTINCT c.page_id::text AS page,p.fetched_at AS cutoff,
      m#>>'{tournament,providerTournamentId}' AS stage,t->>'team' AS team,o->>'name' AS name,
      t->'missing' AS missing,t->'review' AS review,t->>'rosterSha' AS "rosterSha"
    FROM (SELECT * FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c
    JOIN schedule_feed.pages p ON p.id=c.page_id
    CROSS JOIN LATERAL jsonb_array_elements(c.slots) s
    CROSS JOIN LATERAL jsonb_array_elements(s->'lineups') t
    CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
    CROSS JOIN LATERAL jsonb_array_elements(m->'opponents') o
    WHERE t->>'reason'='missing_links' AND s->>'id'=m->>'providerMatchId'
      AND o->>'providerTeamId'=t->>'team' ORDER BY stage,team`);
  return rows;
}

export async function serverReport(client) {
  const {rows:[row]}=await client.query(`SELECT c.page_id::text AS page,r.data_page::text AS origin,
      r.input_sha,d.body,d.digest,p.fetched_at
    FROM (SELECT page_id FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c
    JOIN schedule_feed.pages p ON p.id=c.page_id
    JOIN bo3_watch.account_reports r ON r.page_id=c.page_id
    JOIN bo3_watch.account_reports d ON d.page_id=r.data_page AND d.input_sha=r.input_sha
      AND d.release_sha=r.release_sha AND d.data_page=d.page_id`);
  if(!row)throw Error('pending');
  assert(sha(row.body)===row.digest);
  const saved=JSON.parse(row.body);
  assert(saved.page===row.origin && Array.isArray(saved.teams) && Date.parse(saved.cutoff)<=row.fetched_at.getTime());
  return {key:row.input_sha,result:{...saved,page:row.page,cutoff:row.fetched_at.toISOString(),computedOn:row.origin}};
}

async function current(url,server=false) {
  const ops=new URL(url);
  ops.pathname='/dota_operations_stage';
  const client=new pg.Client({connectionString:ops.href,connectionTimeoutMillis:5000,statement_timeout:5000,
    options:'-c default_transaction_read_only=on'});
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const cycle=await client.query(`SELECT p.fetched_at BETWEEN now()-interval '5 minutes' AND now() AS fresh
      FROM (SELECT page_id FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c
      JOIN schedule_feed.pages p ON p.id=c.page_id`);
    if(!cycle.rows[0]?.fresh)throw Error('stale_cycle');
    const rows=server?await serverReport(client):await latest(client);
    await client.query('COMMIT');
    return rows;
  }
  finally {await client.end();}
}

export function parseRegistry(receipt,cutoff) {
  assert(typeof receipt.body==='string' && sha(receipt.body)===receipt.sha256 &&
    Date.parse(receipt.fetchedAt)<Date.parse(cutoff));
  return ProPlayersSchema.parse(JSON.parse(receipt.body));
}

export async function archiveMaps() {
  const bytes=await readFile(new URL('../../../docs/evidence/s3-09-bo3-premier-inventory.json.gz',import.meta.url));
  assert.equal(sha(bytes),archiveSha);
  const {history}=prepareReleaseHistory(JSON.parse(gunzipSync(bytes)));
  return history;
}

export function buildReport(rows,{page,cutoff,frame,catalogue,publication,registry,openDota,history,past}) {
  assert(numeric(page) && Date.parse(cutoff)<=Date.now() && rows.every(r=>r.page===page &&
    numeric(r.stage)&&numeric(r.team)&&new Date(r.cutoff).toISOString()===cutoff &&
    /^[a-f0-9]{64}$/.test(r.rosterSha)));
  assert.equal(new Set(rows.map(r=>r.stage+'/'+r.team)).size,rows.length);
  assert(BigInt(history.snapshotAtUs)<BigInt(Date.parse(cutoff))*1000n);
  const source=evidence({catalogue,registry,publication,frame,archive:history.maps,past,cutoff});
  const teams=rows.map(r=>{
    const anchors=r.review.filter(p=>p.anchor).map(p=>p.anchor);
    const players=reviewPlayers(r,source);
    return {stage:r.stage,team:r.team,name:r.name,rosterSha:r.rosterSha,anchors,players};
  });
  checkStage(teams,source.owners);
  for(const t of teams)t.past=pastLineups(t.players,t.anchors,past);
  return {page,cutoff,maps:source.count,archiveSha,epl:past.length?eplSha:null,r2:frame.digest,catalogue:catalogue.sha256,
    peer:publication?.sha256??null,openDota,teams};
}

export async function report(rows,receipt) {
  const {page}=rows[0],cutoff=new Date(rows[0].cutoff).toISOString();
  const registry=receipt?parseRegistry(receipt,cutoff):[];
  const url=new URL(process.env.RESEARCH_DATABASE_URL);
  assert.equal(url.pathname,'/dota_registry');
  url.searchParams.set('options','-c default_transaction_read_only=on');
  const db=createDatabase(url.href);
  try {
    const [frame,catalogue,publication]=await Promise.all([
      loadMonitorHistory(process.env),readSharedCatalogue(db),readPc2Publication(cutoff)]);
    const past=await previousSlots(cutoff);
    return buildReport(rows,{page,cutoff,frame,catalogue,publication,registry,
      openDota:receipt?.sha256??null,history:await archiveMaps(),past});
  } finally {await db.destroy();}
}

export function formatReport(result) {
  const lines=[`Снимок ${result.page} · ${result.cutoff} · ${result.maps} pro-карт · только для проверки`];
  const labels={review:'нужна проверка',unknown:'нет совпадений',ambiguous:'несколько вариантов',conflict:'конфликт'};
  if(!result.epl)lines.push('Архив EPL не применён.');
  if(!result.openDota)lines.push('Дополнительный справочник OpenDota не подключён.');
  for(const t of result.teams) {
    lines.push(`${t.name?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').slice(0,100)||t.team} · этап ${t.stage} · известных аккаунтов ${t.anchors.length}/5`);
    for(const p of t.players) {
      lines.push(`  ${p.name||'—'} · PandaScore ${p.id} · ${labels[p.status]}`);
      for(const c of p.candidates)lines.push(`    Steam32 ${c.account} · ${c.sources.join(', ')} · карт в выборке ${c.maps} · вместе ${c.together??'—'} · ${c.r2?'ID есть в R2':'ID вне R2'}`+
        c.previous.map(x=>` · ${x.team} (${x.refs.join(', ')})`).join(''));
    }
    for(const g of t.past)lines.push(`  ${g.team} · ${g.ref} · совпадений с вариантами ${g.overlap}/5`+
      (g.unassigned?` · отдельно играл ${g.unassigned}, связь с заявкой не установлена`:''));
  }
  return lines.join('\n');
}

// A new schedule timestamp alone does not change the roster. Remember only
// successful reads so a transient registry error cannot hide a new team.
export function watchChanges(render) {
  let previous;
  return async (rows,force=false)=>{
    const key=JSON.stringify(rows.map(({page,cutoff,...team})=>team));
    if(!force&&previous===key)return;
    const output=await render(rows);
    previous=key;
    return output;
  };
}

async function main(args) {
  const flags=new Set(args);
  const file=async flag=>readFile(args[args.indexOf(flag)+1],'utf8');
  const follow=flags.has('--follow'),server=flags.has('--server');
  if(server&&(flags.has('--replay')||flags.has('--registry')))throw Error('server_options');
  if(follow&&flags.has('--replay'))throw Error('offline_watch');
  const receipt=flags.has('--registry')?JSON.parse(await file('--registry')):null;
  const refresh=watchChanges(async rows=>{
    if(!rows.length)return flags.has('--json')?'{"teams":[]}':'В цикле нет заявок с недостающими связями.';
    if(rows.some(r=>!r.review))throw Error('old_cycle');
    const result=await report(rows,receipt);
    return flags.has('--json')?JSON.stringify(result):formatReport(result);
  });
  let started=false,retry=false,lastKey;
  do {
    try {
      if(server) {
        const {key,result}=await current(process.env.RESEARCH_DATABASE_URL,true);
        if(retry||lastKey!==key)console.log(flags.has('--json')?JSON.stringify(result):
          result.teams.length?formatReport(result):`Снимок ${result.page} · заявок с недостающими связями нет.`);
        lastKey=key;
      } else {
        const rows=flags.has('--replay')?JSON.parse(Buffer.from((await file('--replay')).trim(),'hex')):await current(process.env.RESEARCH_DATABASE_URL);
        const output=await refresh(rows,retry);
        if(output!==undefined)console.log(output);
      }
      started=true;
      retry=false;
    } catch(e) {
      if(!started&&!(server&&follow&&e.message==='pending'))throw e;
      retry=true;
      console.error('Нет свежих данных для проверки аккаунтов. Повтор через минуту.');
    }
    if(follow)await delay(60000);
  } while(follow);
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  main(process.argv.slice(2)).catch(e=>{
    if(['pending','server_options'].includes(e.message)){
      console.error(e.message==='pending'?'Отчёт VPS по новому циклу ещё не готов.':'Для --server не нужны --registry и --replay.');
      process.exitCode=1;
      return;
    }
    if(e.message==='offline_watch'||e.message==='stale_cycle') {
      console.error('Для проверки нужен свежий цикл VPS. Режим --follow несовместим с --replay.');
      process.exitCode=1;
      return;
    }
    console.error(e.message==='old_cycle'?'В цикле нет имён игроков. Для старого сборщика используйте --replay с выгрузкой review-input.sql.':
      'Не удалось проверить источники BO3. Проверьте снимок, даты и доступ к реестру.');
    process.exitCode=1;
  });
