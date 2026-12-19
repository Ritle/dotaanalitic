import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import pg from 'pg';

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
  let previous,interval,busy=false;
  async function display() {
    if(busy)return;
    busy=true;
    try {
      const {rows:[row]}=await client.query(`SELECT a.code,a.meetings,c.completed_at AS completed,c.slots,
        (a.code IS NULL OR a.code IN ('ok','forecast_at_risk')) AND
        (c.completed_at IS NULL OR c.completed_at<=now()-interval '5 minutes') AS stalled
        FROM (SELECT 1) anchor LEFT JOIN (SELECT * FROM bo3_watch.alerts ORDER BY recorded_at DESC LIMIT 1) a ON true
        LEFT JOIN (SELECT completed_at,slots FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) c ON true`);
      const state=JSON.stringify([row.code,row.stalled,row.meetings?.map(id=>
        [id,row.slots?.find(s=>s.id===id)?.status])]);
      if(state!==previous)console.log(describe(row));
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
