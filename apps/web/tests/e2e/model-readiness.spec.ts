import { test, expect } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { testDatabase } from '../../../../tests/helpers/postgres';
import { sql } from '../../../../packages/db/src/index';
import { buildApp } from '../../../api/src/app';
import { readConfig } from '../../../api/src/config';
import { AuthService } from '../../../api/src/modules/auth/service';
let database: Awaited<ReturnType<typeof testDatabase>>, api: FastifyInstance;
test.beforeEach(async ({ page }) => {
  database = await testDatabase(); const password = randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('synthetic-readiness-browser', password);
  api = await buildApp(readConfig({ DATABASE_URL: database.url, WEB_ORIGIN: 'http://127.0.0.1:5179' }), { db: database.db, logger: false,
    pandascoreFetch:async()=>{throw Error('Unexpected provider request');} });
  await api.listen({ host: '127.0.0.1', port: 3151 }); await page.goto('/login');
  await page.getByLabel('Логин').fill('synthetic-readiness-browser'); await page.getByLabel('Пароль').fill(password);
});
test.afterEach(async () => {
  try {
    for (const table of ['scenarios', 'prediction_runs', 'v1_model_artifacts', 'model_activation_events'])
      expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
  } finally { await api?.close(); await database?.close(); }
});
test('shows actual series and Draft Lab availability without consulting the retired map model', async ({ page }) => {
  let release = () => {}, seen = () => {},legacyReads=0;
  const gate = new Promise<void>(r => release = r), started = new Promise<void>(r => seen = r);
  await page.route('**/api/v1/models/modes', async route => { seen(); await gate; await route.continue(); });
  await page.route('**/api/v1/models/readiness',async route=>{
    legacyReads++;await route.fulfill({json:{stage:'pre_match',status:'model_eligible',
      checkedAt:new Date().toISOString(),modelId:'00000000-0000-4000-8000-000000000001',
      reason:null,reportSha256:'a'.repeat(64),teamAWinProbability:null}});
  });
  try {
    await page.getByRole('button', { name: 'Войти', exact: true }).click(); await started;
    const region = page.getByRole('region', { name: 'Статус моделей', exact: true });
    await expect(region).toContainText('Проверяем доступность прогнозов…');
    await expect(region.getByRole('button')).toBeDisabled(); release();
    const series=region.getByRole('region',{name:'Прогноз серии',exact:true});
    const draft=region.getByRole('region',{name:'Draft Lab',exact:true});
    await expect(series).toContainText('BO1 / BO3 / BO5');
    await expect(series).toContainText('Прогноз серии пока недоступен.');
    await expect(draft).toContainText('одна карта после драфта');
    await expect(draft).toContainText('10 разных выбранных героев');
    await expect(draft).toContainText('Прогноз карты пока недоступен.');
    await expect(series.getByRole('link')).toHaveAttribute('href','/upcoming');
    await expect(draft.getByRole('link',{name:'Открыть Draft Lab из Live →'})).toHaveAttribute('href','/live');
    await expect(draft.getByRole('link',{name:'Сохранённые драфты →'})).toHaveAttribute('href','/scenarios');
    await expect(region).toContainText(/Проверено: .*UTC/);
    await expect(region).not.toContainText('До драфта · одна профессиональная карта');
    await expect(region).not.toContainText('Модель прошла проверку реестра.');
    await expect(region).not.toContainText('%');expect(legacyReads).toBe(0);
    await region.screenshot({path:'test-results/prediction-modes.png'});
  } finally { release(); }
});
test('refresh failure and an invalid eligibility response cannot make either mode appear ready; 401 ends the session', async ({ page }) => {
  let phase='actual',release=()=>{},seen=()=>{};
  const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>seen=r);
  await page.route('**/api/v1/models/modes',async route=>{
    if(phase==='actual')return route.continue();
    if(phase==='failure'){
      seen();await gate;return route.fulfill({status:500,json:{error:'synthetic-private'}});
    }
    if(phase==='unauthorized')return route.fulfill({status:401,json:{}});
    // Malformed synthetic release claims must not be interpreted as production eligibility.
    return route.fulfill({json:{checkedAt:new Date().toISOString(),
      series:{stage:'pre_match',targetUnit:'series',bestOf:[1,3,5],status:'available',teamAWinProbability:.7},
      postDraft:{stage:'post_draft',targetUnit:'map',requiredDistinctHeroes:10,status:'available',teamAWinProbability:.8}}});
  });
  try{
    await page.getByRole('button',{name:'Войти',exact:true}).click();
    const region=page.getByRole('region',{name:'Статус моделей',exact:true}),refresh=region.getByRole('button');
    await expect(region).toContainText('Прогноз серии пока недоступен.');
    phase='failure';await refresh.click();await started;
    await expect(region).toContainText('Проверяем доступность прогнозов…');
    await expect(region.getByRole('region',{name:'Прогноз серии',exact:true})).toHaveCount(0);
    release();await expect(region.getByRole('alert')).toHaveText('Не удалось проверить доступность прогнозов. Повторите проверку.');
    await expect(region).not.toContainText('synthetic-private');
    phase='malformed';await refresh.click();await expect(region.getByRole('alert')).toBeVisible();
    await expect(region).not.toContainText('%');await expect(region).not.toContainText('Модель прошла проверку реестра.');
    phase='actual';await refresh.click();await expect(region).toContainText('Прогноз карты пока недоступен.');
    phase='unauthorized';await refresh.click();await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('region',{name:'Статус моделей',exact:true})).toHaveCount(0);
  }finally{release();}
});
