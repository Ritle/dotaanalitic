import {createHash,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {beforeAll,afterAll,expect,test} from 'vitest';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticMonitoring} from '../../../tests/fixtures/monitoring';
import {monitorPollOverdue} from '../../../packages/contracts/src/monitoring';
import {historyEvent,readMonitoringHistory} from '../src/modules/ops/monitoring-history';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{
 database=await testDatabase();
 for(const file of ['status.sql','history.sql'])
  await sql.raw(await readFile(new URL('../../../tools/research/h2-vps/'+file,import.meta.url),'utf8')).execute(database.db);
},60000);
afterAll(async()=>{await database?.close();});
const count=async()=>Number((await sql<{n:string}>`SELECT count(*)::text n FROM h2_monitor.history`.execute(database.db)).rows[0]!.n);
async function publish(snapshot:unknown){
 const text=JSON.stringify(snapshot),digest=createHash('sha256').update(text).digest('hex');
 await sql`INSERT INTO h2_monitor.status(singleton,payload_text,payload_sha256) VALUES(true,${text},${digest})
  ON CONFLICT(singleton) DO UPDATE SET payload_text=EXCLUDED.payload_text,payload_sha256=EXCLUDED.payload_sha256`.execute(database.db);
}
test('first observation, repeated clock updates, concurrent failures and recovery form one append-only history',async()=>{
 const good=syntheticMonitoring(),before=await count();
 await publish(good);expect(await count()).toBe(before+1);
 await publish({...good,observedAt:new Date().toISOString(),nextAt:new Date(Date.now()+3600000).toISOString(),
  lastPoll:{...good.lastPoll,checkedAt:new Date(Date.now()-10000).toISOString(),sha256:'b'.repeat(64),editions:[...good.lastPoll.editions].reverse()}});
 expect(await count()).toBe(before+1);
 const bad={...good,service:'failed'};
 await Promise.all([publish(bad),publish({...bad,observedAt:new Date().toISOString()})]);
 expect(await count()).toBe(before+2);
 await publish(good);expect(await count()).toBe(before+3);
 const page=await readMonitoringHistory(database.db);
 if(page.status!=='available')throw Error('missing history');
 expect(page.items[0]!.changes).toContainEqual({target:'monitor',kind:'recovered',previous:'problem',current:'ok',detail:'no_problem'});
 expect(page.items[1]!.changes[0]).toMatchObject({kind:'error',detail:'service_failed'});
 expect(page.items[2]!.changes.every(c=>c.kind==='started')).toBe(true);
 await expect(sql`DELETE FROM h2_monitor.history`.execute(database.db)).rejects.toThrow('Immutable monitoring history');
 await expect(sql`UPDATE h2_monitor.history SET payload_text=payload_text`.execute(database.db)).rejects.toThrow('Immutable monitoring history');
});
test('recovery of one tournament is distinct while its peer remains unavailable',()=>{
 const good=syntheticMonitoring();
 const bad={...good,lastPoll:{...good.lastPoll,status:'incomplete' as const,editions:good.lastPoll.editions.map(e=>({...e,health:'incomplete' as const}))}};
 const half={...bad,lastPoll:{...bad.lastPoll,editions:bad.lastPoll.editions.map((e,i)=>i===0?{...e,health:'ok' as const}:e)}};
 const event=historyEvent('1',new Date().toISOString(),half,bad);
 expect(event.changes).toEqual([{target:'fissure-2027-january',kind:'recovered',previous:'problem',current:'ok',detail:'source_changed'}]);
});
test('pagination keeps bigint identifiers as strings and does not overlap pages',async()=>{
 await sql`SELECT setval(pg_get_serial_sequence('h2_monitor.history','id'),9007199254740992)`.execute(database.db);
 const good=syntheticMonitoring();
 for(let i=1;i<=27;i++)await publish({...good,lastPoll:{...good.lastPoll,editions:good.lastPoll.editions.map(e=>({...e,stages:i}))}});
 const first=await readMonitoringHistory(database.db);
 if(first.status!=='available')throw Error('missing history');
 expect(first.items).toHaveLength(25);
 expect(first.items[0]!.id).toBe('9007199254741019');
 expect(first.nextBeforeId).not.toBeNull();
 const second=await readMonitoringHistory(database.db,first.nextBeforeId!);
 if(second.status!=='available')throw Error('missing history');
 expect(second.items.length).toBeGreaterThan(0);
 expect(second.items.some(a=>first.items.some(b=>a.id===b.id))).toBe(false);
 await expect(readMonitoringHistory(database.db,'9223372036854775808')).rejects.toThrow();
});
test('SQL and API agree on the millisecond boundary for overdue events',async()=>{
 for(const [observedAt,expected] of [
  ['2026-12-20T01:05:00.000001Z',false],
  ['2026-12-20T01:05:00.001001Z',true],
  ['2026-12-20T01:04:59.999999Z',false],
 ] as const){
  const good=syntheticMonitoring(),snapshot={...good,observedAt,lastPoll:{...good.lastPoll,checkedAt:'2026-12-20T00:00:00.000Z'}};
  const row=(await sql<{overdue:boolean}>`SELECT (h2_monitor.history_state_v1(${JSON.stringify(snapshot)})#>>'{monitor,4}')::boolean AS overdue`.execute(database.db)).rows[0]!;
  expect(row.overdue).toBe(expected);
  expect(monitorPollOverdue(snapshot,Date.parse(observedAt))).toBe(expected);
 }
});
test('history route requires owner login, rejects bad cursors and supports reading after restart',async()=>{
 const app=await buildApp(readConfig({DATABASE_URL:database.url,MONITOR_DATABASE_URL:database.url}),{db:database.db,logger:false});
 try{
  expect((await app.inject('/api/v1/monitoring/history')).statusCode).toBe(401);
  const password=randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('synthetic-history',password);
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},
   payload:{login:'synthetic-history',password}});
  const cookies=login.headers['set-cookie'],cookie=(Array.isArray(cookies)?cookies:[cookies!]).map(c=>c.split(';')[0]).join('; ');
  const response=await app.inject({url:'/api/v1/monitoring/history',headers:{cookie}});
  expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toMatchObject({status:'available'});
  const restart=await buildApp(readConfig({DATABASE_URL:database.url,MONITOR_DATABASE_URL:database.url}),{db:database.db,logger:false});
  try{
   const again=await restart.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},
    payload:{login:'synthetic-history',password}});
   const againCookies=again.headers['set-cookie'],againCookie=(Array.isArray(againCookies)?againCookies:[againCookies!]).map(c=>c.split(';')[0]).join('; ');
   const restored=await restart.inject({url:'/api/v1/monitoring/history',headers:{cookie:againCookie}});
   expect(restored.statusCode).toBe(200);
   expect(restored.json().items).toEqual(response.json().items);
  }finally{await restart.close();}
  expect((await app.inject({url:'/api/v1/monitoring/history?beforeId=0',headers:{cookie}})).statusCode).toBe(400);
  await sql`UPDATE app_users SET account_role='user' WHERE login='synthetic-history'`.execute(database.db);
  expect((await app.inject({url:'/api/v1/monitoring/history',headers:{cookie}})).statusCode).toBe(403);
 }finally{await app.close();}
});
