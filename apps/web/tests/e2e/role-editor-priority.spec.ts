import {pickScenario,scenarioPicker,clearScenario} from './helpers/scenario-picker';
import {test,expect,type Page} from '@playwright/test';
import {randomBytes,randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedProMaps} from '../../../../tests/helpers/pro-maps';
import {scenarioInput} from '../../../../tests/helpers/scenario';
import {RoleProfileRepository} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,calls=0,duplicate=false;
test.beforeEach(async()=>{
 database=await testDatabase();await seedProMaps(database.db);password=randomBytes(24).toString('base64url');calls=0;duplicate=false;
 const owner=await new AuthService(database.db).provision('synthetic-editor-roles',password),q=scenarioInput();
 await new RoleProfileRepository(database.db).saveBinding(owner.id,q.teamAId,{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
  binding:{stratzTeamId:null,pandaTournamentId:'55',pandaTeamId:'88',pandaPlayers:q.lineupA.map((p,i)=>({playerId:p.playerId!,providerPlayerId:String(2000+i)}))}});
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',ROLE_PROFILES_ENABLED:'true',PANDASCORE_API_TOKEN:'synthetic-editor-panda'}),
  {db:database.db,logger:false,roleProfileFetch:async()=>{calls++;return Response.json({type:'Team',rosters:[{id:88,name:'Synthetic',
   players:q.lineupA.map((_,i)=>({id:2000+i,name:'Synthetic player '+i,role:String(duplicate?1:5-i)}))}]});}});
 await api.listen({host:'127.0.0.1',port:3151});
});
test.afterEach(async()=>{await api?.close();await database?.close();});
const region=(page:Page)=>page.getByRole('region',{name:'Автоопределение ролей A',exact:true});
async function prepare(page:Page,manualSwapBeforePlayers=false){
 await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-editor-roles');await page.getByLabel('Пароль').fill(password);
 await Promise.all([page.waitForResponse(r=>r.url().endsWith('/auth/login')),page.getByRole('button',{name:'Войти',exact:true}).click()]);
 await page.getByRole('heading',{name:'Справочники',exact:true}).waitFor();await page.goto('/scenarios/new');const q=scenarioInput();
 await pickScenario(page,'Команда A: поиск по названию',q.teamAId);
 await pickScenario(page,'Команда B: поиск по названию',q.teamBId);await page.getByLabel('Срез данных UTC',{exact:true}).fill('2024-01-03T00:00');
 await page.getByLabel('Название',{exact:true}).fill('Синтетический приоритет ролей');
 if(manualSwapBeforePlayers)await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('5');
 for(const p of q.lineupA)await pickScenario(page,`A: игрок ${p.rolePos}`,p.playerId!);
 for(const p of q.lineupB)await pickScenario(page,`B: игрок ${p.rolePos}`,p.playerId!);
 if(manualSwapBeforePlayers)await page.getByLabel('A: герой роли 5',{exact:true}).selectOption('1');
 return q;
}
test('history assigns roles without moving the selected player cards or provider HTTP',async({page})=>{
 const q=await prepare(page);
 await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 for(const p of q.lineupA){
  await expect(scenarioPicker(page,`A: игрок ${p.rolePos}`).getByRole('status')).toHaveAttribute('data-selected-id',p.playerId!);
  await expect(page.getByLabel(`A: роль игрока ${p.rolePos}`,{exact:true})).toHaveValue(String(p.rolePos));
 }
 expect(calls).toBe(0);
});

test('a role selected before all five players are filled stays manual and preserves the draft',async({page})=>{
 const q=await prepare(page,true);
 await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 await expect(region(page).getByLabel('Автоподстановка ролей A',{exact:true})).not.toBeChecked();
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
 await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('5');
 await expect(page.getByLabel('A: герой роли 5',{exact:true})).toHaveValue('1');await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveValue('');
 expect(calls).toBe(0);
});

test('role belongs to the fixed player card; hero, stand-in and assignments survive save and reload',async({page})=>{
 const q=await prepare(page),card=page.locator('[data-player-card="A:1"]'),node=await card.elementHandle();
 await expect(page.locator('[data-player-card^="A:"]')).toHaveCount(5);
 await page.getByLabel('A: замена игрока 1',{exact:true}).check();await page.getByLabel('A: герой роли 1',{exact:true}).selectOption('1');
 const confirmed=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});await confirmed.check();
 await card.getByRole('combobox').selectOption('5');
 expect(await node!.evaluate(n=>n===document.querySelector('[data-player-card="A:1"]'))).toBe(true);
 for(const p of q.lineupA)await expect(scenarioPicker(page,`A: игрок ${p.rolePos}`).getByRole('status')).toHaveAttribute('data-selected-id',p.playerId!);
 for(let i=1;i<=5;i++)await expect(page.getByLabel(`A: роль игрока ${i}`,{exact:true})).toHaveValue(String(i===1?5:i===5?1:i));
 await expect(confirmed).not.toBeChecked();await expect(region(page).getByLabel('Автоподстановка ролей A',{exact:true})).not.toBeChecked();
 await expect(page.getByLabel('A: герой роли 5',{exact:true})).toHaveValue('1');await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveValue('');
 await expect(page.getByLabel('A: замена игрока 1',{exact:true})).toBeChecked();
 await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await card.screenshot({path:'test-results/player-role-card-mobile.png'});
 await confirmed.check();const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/scenarios')&&r.request().method()==='POST'),page.getByRole('button',{name:'Сохранить сценарий',exact:true}).click()]);
 const saved=await response.json();expect(saved.input.lineupA.find((p:{playerId:string})=>p.playerId===q.lineupA[0]!.playerId)).toMatchObject({rolePos:5,isStandin:true});
 expect(saved.input.draft.assignments).toContainEqual({teamSlot:'A',rolePos:5,heroId:1});
 await expect(page.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
 await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('5');
 await page.reload();await expect(scenarioPicker(page,'A: игрок 5').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
 await expect(page.getByLabel('A: герой роли 5',{exact:true})).toHaveValue('1');await expect(page.getByLabel('A: замена игрока 5',{exact:true})).toBeChecked();expect(calls).toBe(0);
});

test('Panda assigns roles without moving cards; manual role overrides survive until auto is enabled',async({page})=>{
 const q=await prepare(page);await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/lineup-role-profiles')&&r.request().postDataJSON()?.refreshProfiles===true),region(page).getByRole('button',{name:'Обновить профили API A',exact:true}).click()]);
 expect((await response.json()).canAutoApply).toBe(false);
 await expect(region(page).getByText('Определено автоматически · PandaScore',{exact:true})).toHaveCount(5);
 const grounds=region(page).locator(`[data-role-player-id="${q.lineupA[0]!.playerId}"] > details`);
 await expect(grounds.getByText(/^STRATZ:/)).not.toBeVisible();await grounds.locator('summary').first().click();
 await expect(grounds.getByText('PandaScore: 5 · учтено',{exact:true})).toBeVisible();await expect(grounds.getByText(/^STRATZ:/)).toContainText('Источник не настроен');
 await grounds.locator('summary').first().click();
 await expect(region(page).getByText('Источники расходятся',{exact:false}).first()).toBeVisible();
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
 await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('5');
 await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('1');
 const auto=region(page).getByLabel('Автоподстановка ролей A',{exact:true});await expect(auto).not.toBeChecked();
 await region(page).getByRole('button',{name:'Обновить профили API A',exact:true}).click();await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('1');expect(calls).toBe(1);
 await auto.check();await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('5');
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
});

test('duplicate proposed roles are shown without assigning the remaining positions',async({page})=>{
 duplicate=true;const q=await prepare(page);await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 await region(page).getByRole('button',{name:'Обновить профили API A',exact:true}).click();
 await expect(region(page).getByText('Совпали позиции нескольких игроков. Расставьте их вручную.',{exact:true})).toBeVisible();
 await expect(region(page).getByRole('button',{name:'Применить роли A',exact:true})).toBeDisabled();
 for(const p of q.lineupA)await expect(scenarioPicker(page,`A: игрок ${p.rolePos}`).getByRole('status')).toHaveAttribute('data-selected-id',p.playerId!);
});

test('a late source response preserves the manually reassigned player, hero and stand-in through reload',async({page})=>{
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let held=false;
 await page.route('**/api/v1/lineup-role-profiles',async route=>{
  if(route.request().postDataJSON().teamId===scenarioInput().teamAId&&!held){held=true;const response=await route.fetch();started();await gate;await route.fulfill({response});}
  else await route.continue();
 });
 const q=await prepare(page);await entered;
 const playerId=q.lineupA[0]!.playerId!;
 const displacedId=q.lineupA[4]!.playerId!;
 const confirm=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});
 try{
  await page.getByLabel('A: герой роли 1',{exact:true}).selectOption('1');
  await page.getByLabel('A: замена игрока 1',{exact:true}).check();
  await confirm.check();
  await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('5');
 }finally{release();}
 await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 await expect(region(page).getByLabel('Автоподстановка ролей A',{exact:true})).not.toBeChecked();
 await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('5');
 await expect(page.getByLabel('A: роль игрока 5',{exact:true})).toHaveValue('1');
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',playerId);
 await expect(scenarioPicker(page,'A: игрок 5').getByRole('status')).toHaveAttribute('data-selected-id',displacedId);
 await expect(page.getByLabel('A: герой роли 5',{exact:true})).toHaveValue('1');
 await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveValue('');
 await expect(page.getByLabel('A: замена игрока 1',{exact:true})).toBeChecked();
 await expect(page.getByLabel('A: замена игрока 5',{exact:true})).not.toBeChecked();
 await expect(confirm).not.toBeChecked();
 await confirm.check();
 const [response]=await Promise.all([
  page.waitForResponse(r=>r.url().endsWith('/scenarios')&&r.request().method()==='POST'),
  page.getByRole('button',{name:'Сохранить сценарий',exact:true}).click(),
 ]);
 expect(response.status()).toBe(201);
 const saved=await response.json();
 expect(saved.input.lineupA).toEqual(expect.arrayContaining([
  expect.objectContaining({playerId,rolePos:5,isStandin:true}),
  expect.objectContaining({playerId:displacedId,rolePos:1,isStandin:false}),
 ]));
 expect(saved.input.draft.assignments).toContainEqual({teamSlot:'A',rolePos:5,heroId:1});
 await expect(page.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
 await page.reload();
 await expect(scenarioPicker(page,'A: игрок 5').getByRole('status')).toHaveAttribute('data-selected-id',playerId);
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',displacedId);
 await expect(page.getByLabel('A: герой роли 5',{exact:true})).toHaveValue('1');
 await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveValue('');
 await expect(page.getByLabel('A: замена игрока 5',{exact:true})).toBeChecked();
 await expect(page.getByLabel('A: замена игрока 1',{exact:true})).not.toBeChecked();
});

test('manual player replacements also survive a late initial source response',async({page})=>{
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let held=false;
 await page.route('**/api/v1/lineup-role-profiles',async route=>{
  if(route.request().postDataJSON().teamId===scenarioInput().teamAId&&!held){held=true;const response=await route.fetch();started();await gate;await route.fulfill({response});}
  else await route.continue();
 });
 const q=await prepare(page);await entered;
 await clearScenario(page,'A: игрок 2');await pickScenario(page,'A: игрок 1',q.lineupA[1]!.playerId!);await pickScenario(page,'A: игрок 2',q.lineupA[0]!.playerId!);
 release();await expect(region(page).getByText('Определено автоматически · Pro-история',{exact:true})).toHaveCount(5);
 await expect(region(page).getByLabel('Автоподстановка ролей A',{exact:true})).not.toBeChecked();
 await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[1]!.playerId!);
});
