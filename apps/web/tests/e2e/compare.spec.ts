import {test,expect,type Page} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedCompare} from '../../../../tests/helpers/compare';
import {catalogTeamId,catalogPlayerId} from '../../../../tests/helpers/catalog';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
import {clearScenario} from './helpers/scenario-picker';
import {sql} from '../../../../packages/db/src/index';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string;
test.beforeAll(async()=>{
  database=await testDatabase();await seedCompare(database.db);password=randomBytes(24).toString('base64url');
  await sql`INSERT INTO players(id,nickname) VALUES(12347,'')`.execute(database.db);
  await new AuthService(database.db).provision('synthetic-compare-browser',password);
  api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179'}),{db:database.db,logger:false});await api.listen({host:'127.0.0.1',port:3151});
});
test.afterAll(async()=>{await api?.close();await database?.close();});
const playerField=(slot:string,role:number)=>`${slot}: игрок ${role}`;
test('owner adds and removes a comparison account from the player card',async({page})=>{
  const additional=String(BigInt(catalogPlayerId)+10n);
  await sql`UPDATE players SET opendota_account_id=1010 WHERE id=${additional}`.execute(database.db);
  await page.goto('/');
  await page.getByLabel('Логин').fill('synthetic-compare-browser');
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('button',{name:'Выйти',exact:true})).toBeVisible();
  await page.goto('/players/'+catalogPlayerId);
  const card=page.getByRole('region',{name:'Аккаунты игрока для сравнения команд'});
  await card.getByText('Добавить аккаунт игрока').click();
  await card.getByLabel('Дополнительный Steam32').fill('1010');
  await card.getByLabel('Ссылка на подтверждение').fill('https://example.org/synthetic-roster');
  await card.getByRole('button',{name:'Подтвердить связь'}).click();
  await expect(card.getByRole('listitem')).toContainText('Steam32 1010');
  await page.reload();
  await card.getByRole('button',{name:'Снять связь'}).click();
  await expect(card.getByRole('status')).toHaveText('Связь снята.');
  await expect(card.getByRole('listitem')).toHaveCount(0);
});
async function pick(page:Page,label:string,query:string,id:string){const field=page.getByRole('region',{name:label,exact:true});
 if(await field.getByRole('button',{name:'Заменить',exact:true}).count())await field.getByRole('button',{name:'Заменить',exact:true}).click();
 await field.getByRole('searchbox').fill(query);await field.getByRole('searchbox').press('Enter');await field.locator(`button[data-catalog-id="${id}"]`).click();}
test('compare shows the confirmed OpenDota organization for a PandaScore catalogue team',async({page})=>{
  await sql`UPDATE teams SET opendota_team_id=6201 WHERE id=${catalogTeamId}`.execute(database.db);
  await sql`INSERT INTO teams(id,name) VALUES(9201,'Synthetic Tournament Aurora')`.execute(database.db);
  await sql`INSERT INTO provider_team_catalogue(provider,external_team_id,team_id,source,recorded_at)
    VALUES('pandascore',7201,9201,'{}','2023-12-30')`.execute(database.db);
  await sql`INSERT INTO tournament_history_organizations
      (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids,confirmed_at)
    SELECT id,7201,6201,1,${'a'.repeat(64)},ARRAY[8001,8002]::bigint[],'2024-01-02T23:00:00Z' FROM app_users`.execute(database.db);
  await page.goto('/login');
  await page.getByLabel('Логин').fill('synthetic-compare-browser');
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.goto('/compare?teamA=9201&teamB=9007199254740994');
  await page.getByLabel('Сравнение: начало UTC',{exact:true}).fill('2024-01-01T00:00');
  await page.getByLabel('Сравнение: срез UTC',{exact:true}).fill('2024-01-03T00:00');
  await page.getByRole('button',{name:'Сравнить команды',exact:true}).click();
  const table=page.getByRole('table',{name:'Показатели двух команд',exact:true});
  await expect(table.getByRole('columnheader').nth(1)).toContainText('Synthetic Tournament Aurora');
  await expect(table.getByRole('row').filter({hasText:'Организация · весь период'})).toContainText('N = 2');
  await expect(table.getByText('История организации взята из OpenDota · Synthetic Aurora #6201',{exact:true})).toBeVisible();
  await expect(table.getByRole('row').filter({hasText:'Закрытые квалификации'}).getByRole('cell').first())
    .toContainText('Проверенных карт за выбранный период с этими фильтрами нет.');
  await expect(table.getByRole('row').filter({hasText:'Выбранная пятёрка · эта организация'})).toContainText('N = неизвестно');
});

test('compare keeps organization, actual H2H and selected fives separate with replacement, missing IDs and mobile layout',async({page})=>{
  const reads:string[]=[];page.on('request',r=>{if(/\/api\/v1\/players\/\d+$/.test(r.url()))reads.push(r.url());});
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-compare-browser');await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.goto('/compare');
  await pick(page,'Команда A: поиск по названию','Aurora',catalogTeamId);
  await pick(page,'Команда B: поиск по названию','Aurora','9007199254740994');
  await page.getByLabel('Сравнение: начало UTC',{exact:true}).fill('2024-01-01T00:00');await page.getByLabel('Сравнение: срез UTC',{exact:true}).fill('2024-01-03T00:00');
  for(let i=0;i<5;i++){
    await pick(page,playerField('A',i+1),i<2?'Twin':`Synthetic Player ${i}`,String(BigInt(catalogPlayerId)+BigInt(i)));
    await pick(page,playerField('B',i+1),i===0?'Synthetic Player 5':'strength',String(BigInt(catalogPlayerId)+5n+BigInt(i)));
  }
  await page.getByLabel('A: замена игрока 1',{exact:true}).check();
  await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('5');
  for(let role=1;role<=5;role++)await expect(page.getByLabel(`A: роль игрока ${role}`,{exact:true})).toHaveValue(String(role===1?5:role===5?1:role));
  await expect(page.getByRole('region',{name:playerField('A',1),exact:true}).getByRole('status')).toHaveAttribute('data-selected-id',catalogPlayerId);
  await expect(page.getByLabel('A: замена игрока 1',{exact:true})).toBeChecked();
  await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('1');
  const submit=page.getByRole('button',{name:'Сравнить команды',exact:true});await submit.click();
  const result=page.getByRole('region',{name:'Результат сравнения',exact:true}),table=page.getByRole('table',{name:'Показатели двух команд',exact:true});
  await expect(result).toBeVisible();await expect(table.getByRole('row').filter({hasText:'Выбранная пятёрка · эта организация'})).toContainText('N = 2');
  await expect(table.getByRole('columnheader').nth(1)).toHaveText('A · Synthetic AuroraДанные записиВнутренний ID: '+catalogTeamId);
  await expect(table.getByText('Внутренний ID: '+catalogTeamId,{exact:true})).not.toBeVisible();
  await result.getByText('A · 10 пар и личная история',{exact:true}).click();
  const twins=result.getByRole('link',{name:'Synthetic Twin',exact:true});await expect(twins).toHaveCount(10);
  expect(new Set(await twins.evaluateAll(links=>links.map(l=>l.getAttribute('href'))))).toEqual(new Set(['/players/'+catalogPlayerId,'/players/'+(BigInt(catalogPlayerId)+1n)]));
  expect(reads).toEqual([]);
  await expect(page.getByRole('group',{name:'H2H двух организаций'})).toContainText('N = 2');await expect(page.getByRole('table',{name:'Карты H2H'})).toContainText('Dire / Radiant');
  await result.screenshot({path:'test-results/compare-desktop.png'});
  await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await result.screenshot({path:'test-results/compare-mobile.png'});
  await pick(page,playerField('A',5),String(BigInt(catalogPlayerId)+10n),String(BigInt(catalogPlayerId)+10n));await expect(result).toHaveCount(0);await submit.click();
  await expect(table.getByRole('row').filter({hasText:'Выбранная пятёрка · эта организация'})).toContainText('N = 0');
  await expect(table.getByRole('row').filter({hasText:'Организация · весь период'})).toContainText('N = 2');
  await clearScenario(page,playerField('A',1));await submit.click();
  await expect(table.getByRole('row').filter({hasText:'Выбранная пятёрка · эта организация'})).toContainText('N = неизвестно');
  await result.getByText('A · 10 пар и личная история',{exact:true}).click();
  await expect(result.getByText('Игрок не указан',{exact:true})).toHaveCount(5);
  await expect(result.getByText('Игрок не указан',{exact:true}).first()).toBeVisible();
  await pick(page,playerField('A',1),'12347','12347');await submit.click();
  await expect(result).toBeVisible();await result.getByText('A · 10 пар и личная история',{exact:true}).click();
  const unnamed=result.getByRole('link',{name:'Игрок без ника',exact:true});await expect(unnamed).toHaveCount(5);
  await expect(unnamed.first()).toHaveAttribute('href','/players/12347');expect(reads).toEqual([]);
  await pick(page,'Команда B: поиск по названию','Literal','9007199254740995');await submit.click();
  await expect(result).toContainText('Нет наблюдаемых профессиональных личных встреч');
  await page.goto(`/compare?teamA=${catalogTeamId}&teamB=999999999`);await submit.click();
  await expect(page.getByRole('alert')).toContainText('Запись не найдена');
  await page.goto(`/compare?teamA=${catalogTeamId}&teamB=${catalogTeamId}`);await submit.click();
  await expect(page.getByRole('alert')).toContainText('две разные команды');
});

test('picker uses names, preserves exact duplicate identities, avoids per-result reads and recovers missing display metadata',async({page})=>{
  await sql`INSERT INTO players(id,nickname) VALUES(12346,'')`.execute(database.db);
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-compare-browser');await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('heading',{name:'Справочники',exact:true}).waitFor();
  await page.goto(`/compare?teamA=${catalogTeamId}`);
  const team=page.getByRole('region',{name:'Команда A: поиск по названию',exact:true});
  await expect(team.getByRole('status')).toContainText('Synthetic Aurora');await expect(team.getByRole('status')).not.toContainText(catalogTeamId);
  const reads:string[]=[];page.on('request',r=>{if(/\/api\/v1\/players\/\d+$/.test(r.url()))reads.push(r.url());});
  const field=page.getByRole('region',{name:playerField('A',1),exact:true});await field.getByRole('searchbox').fill('Synthetic Twin');await field.getByRole('searchbox').press('Enter');
  await expect(field.getByRole('button',{name:/^Выбрать Synthetic Twin/})).toHaveCount(2);await expect(field.getByRole('status')).toHaveCount(0);
  const row=field.getByRole('listitem').filter({has:page.locator(`button[data-catalog-id="${catalogPlayerId}"]`)});
  await expect(row.getByRole('link',{name:'Проверить аккаунт',exact:true})).toHaveAttribute('href','/players/'+catalogPlayerId);
  await expect(row.getByRole('link')).toHaveAttribute('target','_blank');await expect(row.getByText('Внутренний ID: '+catalogPlayerId,{exact:true})).not.toBeVisible();
  await row.getByRole('button').click();await expect(field.getByRole('status')).toContainText('Synthetic Twin');await expect(field.getByRole('status')).not.toContainText(catalogPlayerId);expect(reads).toEqual([]);
  await expect(field.getByRole('searchbox')).toHaveCount(0);await field.screenshot({path:'test-results/catalog-picker-labels-desktop.png'});
  await expect(field.getByRole('status')).toHaveAttribute('data-selected-id',catalogPlayerId);
  const other=page.getByRole('region',{name:playerField('A',2),exact:true});await other.getByRole('searchbox').fill(catalogPlayerId);await other.getByRole('searchbox').press('Enter');await expect(other.locator(`button[data-catalog-id="${catalogPlayerId}"]`)).toBeDisabled();
  await clearScenario(page,playerField('A',1));await field.getByRole('searchbox').fill('12346');await field.getByRole('searchbox').press('Enter');await field.getByRole('button',{name:'Выбрать Игрок без ника',exact:true}).click();
  await expect(field.getByRole('status')).toContainText('Игрок без ника');await expect(field.getByRole('status')).toHaveAttribute('data-selected-id','12346');await expect(field.getByRole('searchbox')).toHaveCount(0);
  await page.setViewportSize({width:360,height:800});await expect.poll(async()=>(await field.boundingBox())!.width).toBeLessThan(360);await field.screenshot({path:'test-results/catalog-picker-player-mobile.png'});await page.setViewportSize({width:1280,height:720});
  await page.route(`**/api/v1/teams/${catalogTeamId}`,r=>r.fulfill({status:503,json:{error:{code:'SYNTHETIC_FAILURE'}}}));await page.reload();
  await expect(team.getByRole('status')).toContainText('Имя недоступно');await expect(team.getByRole('status')).toHaveAttribute('data-selected-id',catalogTeamId);
  await page.unroute(`**/api/v1/teams/${catalogTeamId}`);await team.getByText('Данные выбранной записи',{exact:true}).click();await team.getByRole('button',{name:'Повторить чтение имени',exact:true}).click();await expect(team.getByRole('status')).toContainText('Synthetic Aurora');
  await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await team.screenshot({path:'test-results/catalog-picker-labels-mobile.png'});
});
