import {test, expect, type Page} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {syntheticSchedule, syntheticRosters, scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticPlayerHistory} from '../../../../tests/helpers/player-history';
import {publishTargetSchedule, syntheticTargetMatch} from '../../../../tests/helpers/schedule-target';
import {sql} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';

let database: Awaited<ReturnType<typeof testDatabase>>;
let api: FastifyInstance;
let password: string;
test.setTimeout(120000);
test.beforeEach(async () => {
  database = await testDatabase();
  password = randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('synthetic-series-path', password);
  api = await buildApp(readConfig({
    DATABASE_URL: database.url, WEB_ORIGIN: 'http://127.0.0.1:5179', PANDASCORE_API_TOKEN: scheduleToken,
  }), {
    db: database.db, logger: false,
    playerHistoryProvider: () => syntheticPlayerHistory({mode: 'empty'}),
    catalogueProvider: async () => { throw Error('Synthetic identity catalogue not available'); },
    pandascoreFetch: async url => {
      if (url.pathname === '/dota2/matches/upcoming') return Response.json(syntheticSchedule());
      if (url.pathname.endsWith('/rosters')) return Response.json(syntheticRosters());
      throw Error('Unexpected provider request in synthetic series path');
    },
  });
  await api.listen({host: '127.0.0.1', port: 3151});
});
test.afterEach(async ({page}) => {
  await page.goto('about:blank');
  await api?.close();
  await database?.close();
});
async function open(page: Page) {
  await page.goto('/upcoming');
  await page.getByLabel('Логин').fill('synthetic-series-path');
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', {name: 'Войти', exact: true}).click();
  await page.getByRole('link', {name: 'Предстоящие матчи →'}).click();
  await page.getByRole('button', {name: 'Обновить расписание', exact: true}).click();
  await page.getByRole('button', {name: 'Выбрать', exact: true}).click();
}
const panel = (page: Page) => page.getByRole('region', {name: 'Прогноз всей встречи', exact: true});
async function revisions() {
  return (await sql<{revision: number; snapshot_text: string}>`SELECT revision,snapshot_text FROM series_journal_revisions ORDER BY revision`.execute(database.db)).rows;
}

for(const successful of [true,false])test(`schedule refresh ${successful?'updates':'keeps'} stale series readiness without resetting the selected match`,async({page})=>{
  let reads=0;
  await page.route('**/upcoming/70001/series-forecast/readiness',async route=>{
    reads++;
    const response=await route.fetch(),body=await response.json();
    if(reads===1){
      body.reasons=['SCHEDULE_SOURCE_STALE','SERIES_MODEL_NOT_VALIDATED'];
      body.sourceFetchedAt='2020-01-01T00:00:00.000Z';
    }
    await route.fulfill({response,json:body});
  });
  await open(page);
  await expect(panel(page)).toContainText('Расписание устарело');
  expect(reads).toBe(1);
  const heading=await page.getByRole('region',{name:'Ожидаемые составы',exact:true}).getByRole('heading',{level:2}).innerText();
  if(!successful)await page.route('**/api/v1/upcoming/refresh',route=>route.abort('failed'));
  await page.getByRole('button',{name:'Обновить расписание',exact:true}).click();
  await expect(page.getByRole('button',{name:'Обновить расписание',exact:true})).toBeEnabled();
  if(successful){
    await expect(panel(page)).not.toContainText('Расписание устарело');
    await expect(panel(page).getByRole('button',{name:'Сохранить попытку BO3',exact:true})).toBeEnabled();
    expect(reads).toBe(2);
  }else{
    await expect(panel(page)).toContainText('Расписание устарело');
    expect(reads).toBe(1);
  }
  await expect(page.getByRole('region',{name:'Ожидаемые составы',exact:true}).getByRole('heading',{level:2})).toHaveText(heading);
  await expect(panel(page)).toContainText('Модель победителя встречи ещё не прошла независимую проверку');
  await expect(panel(page)).not.toContainText('%');
  expect(await revisions()).toEqual([]);
});

test('upcoming BO3 preserves one unavailable attempt through response loss, retry and journal reload', async ({page}) => {
  const errors: string[] = [], posts: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  let failRead = true;
  await page.route('**/upcoming/70001/series-forecast/readiness', async route => {
    if (failRead) { failRead = false; await route.abort('failed'); }
    else await route.continue();
  });
  await open(page);
  const target = panel(page);
  await expect(target.getByRole('alert')).toContainText('Не удалось проверить готовность');
  await expect(target.getByRole('button', {name: 'Сохранить попытку BO3'})).toHaveCount(0);
  await target.getByRole('button', {name: 'Повторить проверку'}).click();
  await expect(target).toContainText('Модель победителя встречи ещё не прошла независимую проверку');
  await expect(target).not.toContainText('%');
  const save = target.getByRole('button', {name: 'Сохранить попытку BO3', exact: true});
  await expect(save).toBeEnabled();
  await page.route('**/upcoming/70001/series-forecast/attempts', async route => {
    posts.push(route.request().postData()!);
    if (posts.length === 1) { await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await save.click();
  await expect(target.getByRole('alert')).toContainText('Сохранение не подтверждено');
  await expect.poll(async () => (await revisions()).length).toBe(1);
  const first = await revisions();
  await target.getByRole('button', {name: 'Повторить сохранение'}).click();
  await expect(target).toContainText('Попытка сохранена · версия 1');
  expect(posts).toHaveLength(2);
  expect(posts[0]).toBe(posts[1]);
  expect(await revisions()).toEqual(first);
  await save.click();
  await expect(target).toContainText('Попытка сохранена · версия 1');
  expect(await revisions()).toEqual(first);
  await target.getByRole('link', {name: 'Открыть журнал прогнозов'}).click();
  const journal = page.getByRole('region', {name: 'Предматчевые расчёты BO3', exact: true});
  const row = journal.getByRole('row').filter({hasText: 'Синтетическая Alpha'});
  await expect(row).toContainText('Синтетическая Beta');
  await expect(row).toContainText('Прогноз не выдан');
  await expect(row).toContainText('Версия 1');
  await expect(row).not.toContainText('%');
  await page.reload();
  await expect(row).toContainText('Прогноз не выдан');
  await row.getByText('Версии расчёта', {exact: true}).click();
  await expect(row.getByRole('listitem')).toHaveCount(1);
  expect(await revisions()).toEqual(first);
  for (const table of ['prediction_runs', 'v1_runtime_snapshots', 'scenarios']) {
    expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
  }
  expect(errors).toEqual([]);
});

test('changed opponents between readiness and save show a conflict without recording an invalid attempt', async ({page}) => {
  await open(page);
  const target = panel(page);
  await expect(target.getByRole('button', {name: 'Сохранить попытку BO3'})).toBeEnabled();
  await publishTargetSchedule(database.db, [syntheticTargetMatch({
    providerMatchId: '70001', eventSeries: {providerEventSeriesId: '73001', name: 'Synthetic edition'},
    opponents: [{providerTeamId: '74001', name: 'Синтетическая Alpha'}],
  })]);
  await target.getByRole('button', {name: 'Сохранить попытку BO3'}).click();
  await expect(target.getByRole('alert')).toContainText('Расписание или история встречи изменились');
  await expect(target).toContainText('В расписании ещё не определены две команды');
  await expect(target.getByRole('button', {name: 'Сохранить попытку BO3'})).toHaveCount(0);
  expect(await revisions()).toEqual([]);
});
