import {createHash,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {beforeAll,afterAll,expect,test} from 'vitest';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {syntheticMonitoring} from '../../../tests/fixtures/monitoring';
import {readMonitoring} from '../src/modules/ops/monitoring';
import {buildApp} from '../src/app';
import {readConfig} from '../src/config';
import {AuthService} from '../src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{
 database=await testDatabase();
 await sql.raw(await readFile(new URL('../../../tools/research/h2-vps/status.sql',import.meta.url),'utf8')).execute(database.db);
},60000);
afterAll(async()=>{await database?.close();});
async function publish(snapshot:unknown){
 const text=JSON.stringify(snapshot),digest=createHash('sha256').update(text).digest('hex');
 await sql`INSERT INTO h2_monitor.status(singleton,payload_text,payload_sha256) VALUES(true,${text},${digest})
  ON CONFLICT(singleton) DO UPDATE SET payload_text=EXCLUDED.payload_text,payload_sha256=EXCLUDED.payload_sha256`.execute(database.db);
}
test('saved status has separate publication and actual poll freshness, preserving unknown counts',async()=>{
 const now=new Date('2026-12-20T03:00:00Z'),fixture=syntheticMonitoring(now);
 await publish(fixture);
 const fresh=await readMonitoring(database.db,now);
 expect(fresh).toMatchObject({status:'available',publicationStale:false,pollOverdue:false});
 if(fresh.status!=='available')throw Error('missing status');
 expect(fresh.snapshot.lastPoll!.editions[0]).toMatchObject({stages:0,meetings:null,pairs:null});
 await publish({...fixture,observedAt:'2026-12-20T02:55:00Z',lastPoll:{...fixture.lastPoll,checkedAt:'2026-12-20T01:00:00Z'},lastSuccessfulAt:'2026-12-20T01:00:00Z'});
 expect(await readMonitoring(database.db,now)).toMatchObject({publicationStale:true,pollOverdue:true});
 await publish({...fixture,lastPoll:{...fixture.lastPoll,status:'closed',checkedAt:'2026-12-20T01:00:00Z',
  editions:fixture.lastPoll.editions.map(e=>({...e,health:'closed'}))},lastSuccessfulAt:'2026-12-20T00:00:00Z'});
 expect(await readMonitoring(database.db,now)).toMatchObject({publicationStale:false,pollOverdue:false});
});
test('future clocks and invalid enums cannot be exposed as a healthy status',async()=>{
 const now=new Date('2026-12-20T03:00:00Z'),fixture=syntheticMonitoring(now);
 await publish({...fixture,observedAt:'2026-12-20T04:00:00Z'});
 await expect(readMonitoring(database.db,now)).rejects.toThrow('monitor_clock_invalid');
 await publish({...fixture,timer:'invalid-secret-fixture'});
 await expect(readMonitoring(database.db,now)).rejects.toThrow();
});
test('SQL checksum refuses a changed body with an old digest',async()=>{
 await publish(syntheticMonitoring());
 await expect(sql`UPDATE h2_monitor.status SET payload_text='{}' WHERE singleton`.execute(database.db)).rejects.toThrow();
});
test('monitoring route requires login and reads only the configured database',async()=>{
 await publish(syntheticMonitoring());
 const app=await buildApp(readConfig({DATABASE_URL:database.url,MONITOR_DATABASE_URL:database.url}),{db:database.db,logger:false});
 try{
  expect((await app.inject('/api/v1/monitoring')).statusCode).toBe(401);
  const password=randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('synthetic-monitor',password);
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},
   payload:{login:'synthetic-monitor',password}});
  const cookies=login.headers['set-cookie'],cookie=(Array.isArray(cookies)?cookies:[cookies!]).map(c=>c.split(';')[0]).join('; ');
  const result=await app.inject({url:'/api/v1/monitoring',headers:{cookie}});
  expect(result.statusCode).toBe(200);expect(result.headers['cache-control']).toBe('no-store');
  expect(result.json()).toMatchObject({status:'available',snapshot:{timer:'active',service:'success'}});
  expect(result.body).not.toContain('postgresql://');
  await sql`UPDATE app_users SET account_role='user' WHERE login='synthetic-monitor'`.execute(database.db);
  const denied=await app.inject({url:'/api/v1/monitoring',headers:{cookie}});
  expect(denied.statusCode).toBe(403);
  expect(denied.body).not.toContain('h2-monitor-status-v1');
 }finally{await app.close();}
});
test('unset monitoring is explicit and configuration errors omit connection secrets',()=>{
 expect(readConfig({DATABASE_URL:'synthetic',PANDASCORE_SHARED_DATABASE_URL:'postgresql://reader@localhost/operations'}).MONITOR_DATABASE_URL).toBe('postgresql://reader@localhost/operations');
 expect(readConfig({DATABASE_URL:'synthetic',MONITOR_DATABASE_URL:''}).MONITOR_DATABASE_URL).toBeUndefined();
 expect(()=>readConfig({DATABASE_URL:'synthetic',MONITOR_DATABASE_URL:'not-a-url-private-value'})).toThrow('MONITOR_DATABASE_URL');
});
