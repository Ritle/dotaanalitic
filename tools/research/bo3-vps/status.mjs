import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {readPc2Publication} from '../dl30-pc2-lineups.mjs';

const labels=new Map([
  ['ok','Сбор работает'],['timer_disabled','Таймер выключен'],['collector_failed','Ошибка сборщика'],
  ['collector_stalled','Нет обработки свежего расписания'],['stale_schedule','Расписание устарело'],
  ['forecast_at_risk','Встречи требуют внимания'],['unknown','Нет подтверждения работы оповещений']
]);
const reasons=new Map([
  ['awaiting_opponents','не опубликована пара'],['awaiting_verified_lineups','нет подтверждённых составов'],
  ['unverified_identity','проверить аккаунты'],['insufficient_history','мало истории'],
  ['changed_opponents','замена соперника'],['closed','срок истёк']
]);

// Display only. The monitor never writes or scores with a link from another team.
export function peerLinks(missing,publication) {
  if(!publication || !Array.isArray(publication.lineups))return [];
  const valid=value=>typeof value==='string' && /^[1-9]\d{0,18}$/.test(value);
  const hints=[];
  for(const id of missing) {
    if(!valid(id))continue;
    const teams=publication.lineups.filter(t=>Array.isArray(t?.players) && t.players.some(p=>p?.providerPlayerId===id));
    if(teams.length!==1)continue;
    const [team]=teams;
    if(!valid(team.providerTeamId) || publication.unavailable?.includes(team.providerTeamId) ||
       !(Date.parse(team.boundAt)<=Date.parse(publication.publishedAt)) || team.players.length!==5 ||
       new Set(team.players.map(p=>p?.providerPlayerId)).size!==5 ||
       new Set(team.players.map(p=>p?.accountId)).size!==5 ||
       !team.players.every(p=>valid(p?.providerPlayerId)&&valid(p.accountId)&&BigInt(p.accountId)<=4294967295n))continue;
    const player=team.players.find(p=>p.providerPlayerId===id);
    hints.push({id,account:player.accountId,team:team.providerTeamId,date:new Date(team.boundAt).toISOString().slice(0,10)});
  }
  return hints;
}

export function peerHints(missing,publication) {
  return peerLinks(missing,publication).map(({id,account,team,date})=>
    `  Подсказка ПК2 от ${date} · PandaScore ${id} → Steam32 ${account} · команда ${team} · нужна проверка`);
}

export function lineupReport(slots,names,publication=null) {
  const rows=new Map();
  for(const slot of slots)for(const item of slot.lineups??[]) {
    const team=names.find(t=>t.id===slot.id && t.team===item.team);
    if(!team)continue;
    const key=team.stage+'/'+item.team;
    if(rows.has(key))continue;
    assert([team.stage,item.team,...(item.missing??[])].every(id=>typeof id==='string' && /^[1-9]\d{0,18}$/.test(id)));
    const name=team.name?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim().slice(0,100)||item.team;
    const labels=new Map([
      ['waiting_roster','ожидается заявка'],['team_missing','команды нет в заявке'],
      ['roster_size',`игроков в заявке ${Number(item.size)}, нужен выбор пятёрки`],
      ['linked_roster','5/5 · связи найдены по заявке'],['roster_conflict','конфликт аккаунтов'],
      ['owner_required','проверить владельца'],['source_unavailable','источник недоступен'],
      ['invalid_roster','проверить снимок заявки']
    ]);
    const reason=item.reason==='missing_links' ?
      `${5-item.missing.length}/5 · проверить ID игроков PandaScore ${item.missing.join(', ')}` :
      labels.get(item.reason)??'нужна проверка';
    rows.set(key,[`${name} · этап ${team.stage} · ${reason}`,...peerHints(item.missing??[],publication)].join('\n'));
  }
  return [...rows.values()].join('\n')||'Нет новых сведений о заявках на этой странице.';
}

export function describe(row) {
  const code=row.stalled?'collector_stalled':row.code;
  const slots=row.slots??[];
  const saved=slots.filter(s=>['saved','already_saved'].includes(s.status)).length;
  const lines=[labels.get(code)??labels.get('unknown'),
    `Последняя обработка UTC ${row.completed?.toISOString()??'—'} · прогнозы ${saved} из ${slots.length} BO3 на первой странице`];
  for(const id of row.meetings??[]) {
    assert(typeof id==='string' && /^[1-9][0-9]*$/.test(id));
    const slot=slots.find(s=>s.id===id);
    lines.push(`${id} · ${reasons.get(slot?.status)??'проверить в журнале'}`);
  }
  return lines.join('\n');
}

async function main() {
  const url=new URL(process.env.RESEARCH_DATABASE_URL);
  assert.equal(url.pathname,'/dota_registry');
  url.pathname='/dota_operations_stage';
  const client=new pg.Client({connectionString:url.href,connectionTimeoutMillis:5000,statement_timeout:5000,
    options:'-c default_transaction_read_only=on'});
  const follow=process.argv[2]==='--follow';
  const lineups=process.argv.includes('--lineups');
  let previous,interval,busy=false;
  async function display() {
    if(busy)return;
    busy=true;
    try {
      const {rows:[row]}=await client.query(`SELECT a.code,a.meetings,c.page_id,c.completed_at AS completed,c.slots,
        (a.code IS NULL OR a.code IN ('ok','forecast_at_risk')) AND
        (c.completed_at IS NULL OR c.completed_at<=now()-interval '5 minutes') AS stalled
        FROM (SELECT 1) anchor LEFT JOIN (SELECT * FROM bo3_watch.alerts ORDER BY recorded_at DESC LIMIT 1) a ON true
        LEFT JOIN (SELECT page_id,completed_at,slots FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c ON true`);
      const state=JSON.stringify([row.code,row.stalled,lineups&&row.slots?.map(s=>s.lineups),row.meetings?.map(id=>
        [id,row.slots?.find(s=>s.id===id)?.status])]);
      if(state!==previous)console.log(describe(row));
      if(state!==previous && lineups) {
        const {rows}=await client.query(`SELECT m->>'providerMatchId' AS id,
          m#>>'{tournament,providerTournamentId}' AS stage,o->>'providerTeamId' AS team,o->>'name' AS name
          FROM schedule_feed.pages p CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
          CROSS JOIN LATERAL jsonb_array_elements(m->'opponents') o WHERE p.id=$1`,[row.page_id]);
        let publication=null;
        if(row.slots?.some(s=>s.lineups?.some(t=>t.missing?.length))) {
          try {publication=await readPc2Publication(new Date().toISOString());}
          catch {console.error('Подсказки ПК2 недоступны. Показаны сведения VPS.');}
        }
        console.log(lineupReport(row.slots??[],rows,publication));
      }
      previous=state;
    } finally {busy=false;}
  }
  await client.connect();
  try {
    if(follow)await client.query('LISTEN bo3_watch_status');
    await display();
    if(follow)await new Promise((resolve,reject)=>{
      const refresh=()=>display().catch(reject);
      client.on('notification',refresh);
      client.on('error',reject);
      interval=setInterval(refresh,60000);
      process.once('SIGINT',resolve);
    });
  } finally {clearInterval(interval);await client.end();}
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
  main().catch(()=>{console.error('Не удалось получить состояние BO3. Проверьте подключение к реестру.');process.exitCode=1;});
