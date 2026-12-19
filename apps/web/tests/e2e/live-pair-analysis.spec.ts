import {test,expect,type Page} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedHeroPairs,pairInput} from '../../../../tests/helpers/hero-matchups';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticPlayerHistory} from '../../../../tests/helpers/player-history';
import {pickScenario} from './helpers/scenario-picker';
import {ScenarioRepository,sql} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
import {ScenarioSnapshotSchema} from '@dota/contracts';

let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,ownerId:string;
test.setTimeout(120000);
test.use({actionTimeout:20000});
test.beforeEach(async()=>{
 database=await testDatabase();await seedHeroPairs(database.db);
 password=randomBytes(24).toString('base64url');
 ownerId=(await new AuthService(database.db).provision('synthetic-live-pairs',password)).id;
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,playerHistoryProvider:()=>syntheticPlayerHistory({mode:'empty'}),
  catalogueProvider:async()=>{throw Error('Synthetic catalogue unavailable');},
  pandascoreFetch:async url=>{
   if(url.pathname.endsWith('/rosters'))return new Response(JSON.stringify(syntheticRosters()));
   expect(url.pathname).toBe('/dota2/matches/running');
   const m=syntheticSchedule()[0]!;
   return new Response(JSON.stringify([{...m,status:'running',scheduled_at:'2024-01-03T00:00:00.000Z',
    begin_at:'2024-01-03T00:00:00.000Z',results:[]}]));
  }});
 await api.listen({host:'127.0.0.1',port:3151});
});
test.afterEach(async({page})=>{await page.close();await api?.close();await database?.close();});

test('Draft Lab opens all five archived BO5 maps even when Live is offline',async({page})=>{
 await page.route('**/api/v1/live',route=>route.fulfill({status:503,json:{error:{code:'SYNTHETIC_OFFLINE',message:'Нет связи'}}}));
 const loads:string[]=[];
 page.on('request',req=>{if(req.url().endsWith('/draft-lab/bo5-archive'))loads.push(req.method());});
 await page.goto('/live');
 await page.getByLabel('Логин').fill('synthetic-live-pairs');
 await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Live — матчи сейчас →',exact:true}).click();
 const archive=page.locator('details').filter({hasText:'Draft Lab · архив BO5'});
 await expect(archive).toBeVisible();
 expect(loads).toEqual([]);
 await archive.locator('summary').click();
 for(const [i,id] of ['9141027679','9141250693','9141497146','9141732924','9141880784'].entries()){
  const button=archive.getByRole('button',{name:'Карта '+(i+1),exact:true});
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed','true');
  await expect(archive).toContainText(id);
  await expect(archive.locator('tbody tr')).toHaveCount(10);
  await expect(archive.locator('h3').first()).toContainText(i===0?'Team Liquid':'Team Yandex');
 }
 await expect(archive).toContainText('Вероятность победы не рассчитывалась');
 expect(loads).toEqual(['GET']);
});

test('Live recovers a committed draft after two lost responses without duplicating its map or revision',async({page})=>{
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 const assignments=await prepareLiveDraft(page);
 const requests:unknown[]=[],replies:string[]=[];
 let lost=0;
 await page.route('**/api/v1/scenarios',async route=>{
  if(route.request().method()!=='POST'){await route.continue();return;}
  requests.push(route.request().postDataJSON());
  const response=await route.fetch();
  expect([200,201]).toContain(response.status());
  replies.push(ScenarioSnapshotSchema.parse(await response.json()).id);
  // The actual API commits first. Only the response to the browser is lost.
  if(lost<2){lost++;await route.abort('failed');return;}
  await route.fulfill({response});
 });
 const lab=page.getByRole('region',{name:'Драфт Live-карты',exact:true});
 const save=lab.getByRole('button',{name:'Сохранить карту',exact:true});
 await save.click();
 await expect(lab.getByRole('alert')).toContainText('Не удалось подтвердить создание карты. Повторите сохранение.');
 await expect(save).toBeEnabled();
 expect(lost).toBe(2);expect(requests).toHaveLength(2);
 await expect(page).toHaveURL('/live/70001/draft');
 for(const p of assignments)await expect(page.getByRole('combobox',{name:p.teamSlot+': герой роли '+p.rolePos,exact:true})).toHaveValue(String(p.heroId));
 const repository=new ScenarioRepository(database.db),id=replies[0]!;
 const saved=await repository.get(ownerId,id);
 expect(saved!.input.draft!.assignments).toEqual(assignments);
 expect(saved!.input.context.mapNumber).toBe(2);
 const before=await repository.history(ownerId,id,0);
 expect(await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('dota-live-draft-pending-v1:')))).toHaveLength(1);
 expect(before.items).toHaveLength(1);
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
 await save.click();
 await expect(page).toHaveURL(new RegExp('/scenarios/'+id+'/draft\\?from=live$'));
 await expect.poll(()=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('dota-live-draft-pending-v1:')))).toEqual([]);
 expect(requests).toHaveLength(3);
 expect(requests[1]).toEqual(requests[0]);expect(requests[2]).toEqual(requests[0]);
 expect(new Set(replies)).toEqual(new Set([id]));
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
 expect(await repository.history(ownerId,id,0)).toEqual(before);
 await page.getByText('Статистика пар героев',{exact:true}).click();
 const section=page.getByRole('region',{name:'Пары героев',exact:true});
 await section.getByLabel('Пары: начало периода UTC').fill('2024-01-01T00:00');
 await section.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
 const coverage=section.getByTestId('pair-coverage');
 await expect(coverage).toContainText('Противостояния A → B с историей — 25 из 25');
 await expect(coverage.getByText('Минимум карт на известное сочетание — 2.',{exact:true})).toHaveCount(3);
 expect(await repository.history(ownerId,id,0)).toEqual(before);
 await coverage.screenshot({path:test.info().outputPath('recovered-coverage.png')});
 expect(errors).toEqual([]);
});

async function prepareLiveDraft(page:Page){
 // A controlled browser clock keeps the live draft and the professional-map fixtures on the same timeline.
 await page.clock.install({time:new Date('2024-01-03T00:00:00.000Z')});
 await page.goto('/live');
 await page.getByLabel('Логин').fill('synthetic-live-pairs');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Live — матчи сейчас →',exact:true}).click();
 await page.getByRole('link',{name:'Открыть Draft Lab',exact:true}).click();
 await expect(page).toHaveURL('/live/70001/draft');
 await page.getByText('Выбрать игроков для анализа одной карты',{exact:true}).click();
 const q=pairInput();
 await pickScenario(page,'Команда A в локальной базе',q.teamAId);
 await pickScenario(page,'Команда B в локальной базе',q.teamBId);
 for(const [side,line] of [['A',q.lineupA],['B',q.lineupB]] as const){
  for(const p of line)await pickScenario(page,side+': игрок '+p.rolePos,p.playerId!);
 }
 await page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true}).click();
 const assignments=(['A','B'] as const).flatMap((teamSlot,side)=>Array.from({length:5},(_,i)=>({teamSlot,rolePos:i+1,heroId:side*5+i+1})));
 for(const p of assignments)await page.getByRole('combobox',{name:p.teamSlot+': герой роли '+p.rolePos,exact:true}).selectOption(String(p.heroId));
 await page.getByRole('region',{name:'Драфт Live-карты',exact:true}).getByRole('combobox',{name:/^Номер карты/}).selectOption('2');
 return assignments;
}

test('Live saves ten heroes and a map number, then reopens pair coverage without stale filters or samples',async({page})=>{
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 const assignments=await prepareLiveDraft(page);
 await page.getByRole('button',{name:'Сохранить карту',exact:true}).click();
 await expect(page).toHaveURL(/\/scenarios\/[a-f0-9-]+\/draft\?from=live$/);
 const id=page.url().match(/\/scenarios\/([^/]+)/)![1]!;
 const repository=new ScenarioRepository(database.db);
 const saved=await repository.get(ownerId,id);
 expect(saved!.input.draft!.assignments).toEqual(assignments);
 expect(saved!.input.context.mapNumber).toBe(2);
 const before=await repository.history(ownerId,id,0);
 const mapUrl=page.url();
 await expect.poll(()=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('dota-live-draft-pending-v1:')))).toEqual([]);
 const section=page.getByRole('region',{name:'Пары героев',exact:true});
 const coverage=section.getByTestId('pair-coverage');
 let requests=0;page.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/hero-matchups'))requests++;});
 async function openPairs(){
  await page.getByText('Статистика пар героев',{exact:true}).click();
  await expect(section).toBeVisible();
 }
 await openPairs();
 await section.getByLabel('Пары: начало периода UTC').fill('2024-01-01T00:00');
 await section.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
 await expect(coverage).toContainText('Союзные пары A с историей — 10 из 10');
 await expect(coverage).toContainText('Союзные пары B с историей — 10 из 10');
 await expect(coverage).toContainText('Противостояния A → B с историей — 25 из 25');
 await expect(coverage.getByText('Минимум карт на известное сочетание — 2.',{exact:true})).toHaveCount(3);
 await section.getByLabel('Пары: начало периода UTC').fill('2024-01-02T23:00');
 await expect(coverage).toHaveCount(0);
 await section.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
 await expect(coverage).toContainText('Противостояния A → B с историей — 0 из 25');
 await expect(coverage.getByText('Минимум карт неизвестен.',{exact:true})).toHaveCount(3);
 await page.reload();
 for(const p of assignments)await expect(page.getByRole('combobox',{name:p.teamSlot+': герой роли '+p.rolePos,exact:true})).toHaveValue(String(p.heroId));
 await openPairs();
 await expect(coverage).toHaveCount(0);
 await expect(section.getByLabel('Пары: начало периода UTC')).toHaveValue('');
 await section.getByLabel('Пары: начало периода UTC').fill('2024-01-01T00:00');
 await section.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
 await expect(coverage).toContainText('Противостояния A → B с историей — 25 из 25');
 await expect(coverage.getByText('Минимум карт на известное сочетание — 2.',{exact:true})).toHaveCount(3);
 expect(requests).toBe(3);
 expect(page.url()).toBe(mapUrl);
 expect(await repository.history(ownerId,id,0)).toEqual(before);
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
 await coverage.screenshot({path:test.info().outputPath('coverage.png')});
 await page.getByRole('combobox',{name:'A: герой роли 1',exact:true}).selectOption('11');
 await expect(coverage).toHaveCount(0);
 await page.getByRole('button',{name:'Сохранить карту',exact:true}).click();
 await expect.poll(async()=>(await repository.get(ownerId,id))!.revision).toBe(2);
 await openPairs();
 await expect(coverage).toHaveCount(0);
 await section.getByLabel('Пары: начало периода UTC').fill('2024-01-01T00:00');
 await section.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
 await expect(coverage).toContainText('Союзные пары A с историей — 6 из 10');
 await expect(coverage).toContainText('Союзные пары B с историей — 10 из 10');
 await expect(coverage).toContainText('Противостояния A → B с историей — 20 из 25');
 await expect(coverage.getByText('Минимум карт на известное сочетание — 2.',{exact:true})).toHaveCount(3);
 const revisions=await repository.history(ownerId,id,0);
 expect(revisions.items).toHaveLength(2);
 expect(revisions.items[1]).toEqual(before.items[0]);
 expect(revisions.items[0]!.input.draft!.assignments.find(p=>p.teamSlot==='A'&&p.rolePos===1)!.heroId).toBe(11);
 expect(requests).toBe(4);
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
 await coverage.screenshot({path:test.info().outputPath('revised-coverage.png')});
 expect(errors).toEqual([]);
});

for(const kind of ['committed','not_committed','schedule_unavailable'] as const){
 test('Live restores a pending draft after reload: '+kind,async({page})=>{
  const assignments=await prepareLiveDraft(page);
  const bodies:unknown[]=[];let operationId='',attempts=0;
  await page.route('**/api/v1/scenarios',async route=>{
   if(route.request().method()!=='POST'){await route.continue();return;}
   const body=route.request().postDataJSON();bodies.push(body);operationId=body.requestId;attempts++;
   if(attempts<=2){
    if(kind!=='not_committed'){
     const response=await route.fetch();expect([200,201]).toContain(response.status());
     expect(ScenarioSnapshotSchema.parse(await response.json()).id).toBe(operationId);
    }
    await route.abort('failed');return;
   }
   await route.continue();
  });
  const save=page.getByRole('region',{name:'Драфт Live-карты',exact:true}).getByRole('button',{name:'Сохранить карту',exact:true});
  await save.click();
  await expect(page.getByRole('region',{name:'Драфт Live-карты',exact:true}).getByRole('alert')).toContainText('Повторите сохранение');
  expect(attempts).toBe(2);
  expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(kind==='not_committed'?0:1);
  if(kind==='schedule_unavailable')await page.route('**/api/v1/live',route=>route.fulfill({status:503,json:{error:{code:'SYNTHETIC_OFFLINE',message:'Синтетический источник недоступен'}}}));
  await page.reload();
  const recovery=page.getByRole('region',{name:'Восстановление Live-карты',exact:true});
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText('Номер карты — 2');
  await recovery.screenshot({path:test.info().outputPath('recovery-panel.png')});
  await expect(page.getByRole('region',{name:'Драфт Live-карты',exact:true})).toHaveCount(0);
  await recovery.getByRole('button',{name:'Восстановить карту',exact:true}).click();
  await expect(page).toHaveURL(new RegExp('/scenarios/'+operationId+'/draft\\?from=live$'));
  const repository=new ScenarioRepository(database.db),saved=await repository.get(ownerId,operationId);
  expect(saved!.input.draft!.assignments).toEqual(assignments);
  expect(saved!.input.context.mapNumber).toBe(2);
  expect(attempts).toBe(kind==='not_committed'?3:2);
  for(const body of bodies)expect(body).toEqual(bodies[0]);
  expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
  expect((await repository.history(ownerId,operationId,0)).items).toHaveLength(1);
  await expect.poll(()=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('dota-live-draft-pending-v1:')))).toEqual([]);
  await page.getByText('Статистика пар героев',{exact:true}).click();
  const pairs=page.getByRole('region',{name:'Пары героев',exact:true});
  await pairs.getByLabel('Пары: начало периода UTC').fill('2024-01-01T00:00');
  await pairs.getByRole('button',{name:'Рассчитать пары',exact:true}).click();
  await expect(pairs.getByTestId('pair-coverage')).toContainText('Противостояния A → B с историей — 25 из 25');
  await pairs.getByTestId('pair-coverage').screenshot({path:test.info().outputPath('reload-coverage.png')});
 });
}

test('Live saves when recovery storage is unavailable',async({page})=>{
 await page.addInitScript(()=>Object.defineProperty(window,'sessionStorage',{get(){throw new DOMException('Denied','SecurityError');}}));
 const assignments=await prepareLiveDraft(page);
 let release!:()=>void,started!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
 await page.route('**/api/v1/scenarios',async route=>{
  if(route.request().method()!=='POST'){await route.continue();return;}
  const response=await route.fetch();started();await gate;await route.fulfill({response});
 });
 try{
  await page.getByRole('region',{name:'Драфт Live-карты',exact:true}).getByRole('button',{name:'Сохранить карту',exact:true}).click();
  await entered;
  await expect(page.getByRole('region',{name:'Драфт Live-карты',exact:true}).getByText('Восстановление после перезагрузки недоступно в этой вкладке. Дождитесь подтверждения сохранения перед закрытием страницы.',{exact:true})).toBeVisible();
 }finally{release();}
 await expect(page).toHaveURL(/\/scenarios\/[a-f0-9-]+\/draft\?from=live$/);
 const id=page.url().match(/\/scenarios\/([^/]+)/)![1]!;
 expect((await new ScenarioRepository(database.db).get(ownerId,id))!.input.draft!.assignments).toEqual(assignments);
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
});
