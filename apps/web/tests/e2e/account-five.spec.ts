import {test,expect} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {RecentFiveSchema,RosterCatalogueBindingSchema} from '@dota/contracts';
import {sql} from '../../../../packages/db/src/index';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {syntheticCatalogue} from '../../../../tests/helpers/roster-catalogue';
import {syntheticRosters,syntheticSchedule,scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticPlayerHistory} from '../../../../tests/helpers/player-history';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
import {RosterCatalogueService} from '../../../api/src/modules/upcoming/catalogue-service';
import {syntheticRoleReport} from '../../../../tests/helpers/account-role-report';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string;
const original=RosterCatalogueService.prototype.prepareTournamentTeam;
const fixture=syntheticCatalogue();
const previousNodeEnv=process.env.NODE_ENV;
test.setTimeout(150000);
test.beforeAll(async()=>{
 process.env.NODE_ENV='test'; // Authority writes in this fixture must stay in its isolated DB.
 database=await testDatabase();password=randomBytes(24).toString('base64url');
 const betaReport=syntheticRoleReport(fixture.players.slice(6,11).map(p=>String(p.account_id))),body=JSON.stringify(betaReport);
 await sql`INSERT INTO preparation_authority.account_role_jobs(accounts,report_text,report_sha256,checked_at,expires_at)
  VALUES(${JSON.stringify(betaReport.players.map(p=>p.accountId).sort())}::jsonb,${body},encode(sha256(convert_to(${body},'UTF8')),'hex'),
   ${betaReport.checkedAt},${betaReport.checkedAt}::timestamptz+interval '1 hour')`.execute(database.db);
 await new AuthService(database.db).provision('synthetic-account-five-ui',password);
 // Synthetic map evidence only. Numeric lookup, save, resolve and role writes use the real API/database.
 RosterCatalogueService.prototype.prepareTournamentTeam=async function(...args){
  const result=await original.apply(this,args),side=args[1].teamId==='74001'?'radiant':'dire';
  const at=new Date().toISOString();
  const five=RecentFiveSchema.parse({side,count:3,teamIds:[side==='radiant'?'71':'72'],leagueIds:['1'],checkedAt:at,labels:[],map:{
   status:'ready',mapId:'910001',startedAt:new Date(Date.now()-86400000).toISOString(),source:{provider:'opendota',fetchedAt:at,payloadSha256:'b'.repeat(64)},
   sides:([['radiant','71',0],['dire','72',6]] as const).map(([side,id,offset])=>({side,externalTeamId:id,name:'Synthetic map team '+id,
    players:fixture.players.slice(offset,offset+5).map((p,i)=>({accountId:String(p.account_id),name:p.name,persona:null,heroId:String(i+1+offset)}))}))}});
  return {...result,recentFives:[five]};
 };
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,catalogueProvider:fixture.provider,playerHistoryProvider:()=>syntheticPlayerHistory({mode:'empty'}),
  pandascoreFetch:async url=>Response.json(url.pathname.endsWith('/rosters')?syntheticRosters():syntheticSchedule())});
 await api.listen({host:'127.0.0.1',port:3151});
});
test.afterAll(async()=>{RosterCatalogueService.prototype.prepareTournamentTeam=original;await api?.close();await database?.close();if(previousNodeEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previousNodeEnv;});
test('save numeric fives without aliases, reopen, choose roles and use both teams in a match',async({page},testInfo)=>{
 test.setTimeout(150000);
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 let roleWrites=0;page.on('request',r=>{if(r.url().endsWith('/account-five-roles')&&r.method()==='POST')roleWrites++;});
 let historyFails=false,historyConflict=false;
 let releaseRoleHints:()=>void=()=>{};
 const roleHintGate=new Promise<void>(resolve=>{releaseRoleHints=resolve;});
 await page.route('**/catalogue/account-role-suggestions',async route=>{
  const alpha=route.request().url().includes('/74001/');
  if(!alpha)return route.continue(); // Real API reads the synthetic shared report.
  if(alpha)await roleHintGate;
  const {revision}=route.request().postDataJSON();
  await route.fulfill({json:syntheticRoleReport(fixture.players.slice(0,5).map(p=>String(p.account_id)),revision,new Date().toISOString(),[2,1,3,4,5])});
 });
 await page.route('**/teams/74001/catalogue/account-five-history',route=>{
  if(historyFails)return route.fulfill({status:503,json:{error:{message:'Синтетический архив недоступен.'}}});
  if(historyConflict)return route.fulfill({status:409,json:{error:{code:'ACCOUNT_FIVE_CHANGED'}}});
  const {revision}=route.request().postDataJSON();const at=new Date().toISOString();
  return route.fulfill({json:{revision,checkedAt:at,fromAt:new Date(Date.now()-30*86400000).toISOString(),
   participation:{status:'ready',maps:19,observedAt:at,sources:['valve'],leagues:[{id:'2',tier:'excluded',checkedAt:at}]},
   archive:{status:'ready',exactFiveMaps:0,knownMapsImported:0,players:fixture.players.slice(0,5).map(p=>({accountId:String(p.account_id),maps:0}))}}});
 });
 await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-account-five-ui');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('heading',{name:'Справочники',exact:true}).waitFor();
 await page.goto('/upcoming');await page.getByRole('button',{name:'Обновить расписание',exact:true}).click();
 await page.goto('/tournament-rosters/71001');await page.getByRole('button',{name:'Обновить заявки',exact:true}).click();
 for(const name of ['Синтетическая Alpha','Синтетическая Beta']){
  const team=page.locator('article').filter({has:page.getByRole('heading',{name,exact:true})});
  await team.getByRole('button',{name:'Проверить пятёрку',exact:true}).click();
  const panel=team.getByRole('region',{name:'Ожидаемая пятёрка по сыгранным картам',exact:true});
  await panel.getByRole('button',{name:'Сохранить эту ожидаемую пятёрку',exact:true}).click();
  await expect(panel).toContainText('Сохранены пять аккаунтов · редакция 1');
  if(name==='Синтетическая Alpha'){
   const history=panel.getByRole('region',{name:'История выбранной пятёрки',exact:true});
   await expect(history).toContainText('Из найденных игр в pro-архив вошло 0 из 19.');
   await expect(history).toContainText('не доказывает любительский уровень');
   await expect(history).toContainText('не имеют опыта');
   await history.screenshot({path:testInfo.outputPath('account-five-history.png')});
   historyFails=true;await history.getByRole('button',{name:'Перечитать историю',exact:true}).click();
   await expect(history.getByRole('alert')).toContainText('недоступна');
   await expect(history.getByText('Совместные карты в pro-архиве',{exact:true})).toHaveCount(0);
   historyFails=false;await history.getByRole('button',{name:'Перечитать историю',exact:true}).click();
   await expect(history).toContainText('Из найденных игр в pro-архив вошло 0 из 19.');
   historyConflict=true;await history.getByRole('button',{name:'Перечитать историю',exact:true}).click();
   await expect(history.getByRole('alert')).toContainText('Состав изменился');
   historyConflict=false;await history.getByRole('button',{name:'Перечитать пятёрку',exact:true}).click();
   await expect(history).toContainText('Из найденных игр в pro-архив вошло 0 из 19.');
   await panel.getByRole('button',{name:'Назначить роли',exact:true}).click();
   const selects=panel.getByRole('combobox'),saveRoles=panel.getByRole('button',{name:'Сохранить роли пятёрки',exact:true});
   await expect(selects).toHaveCount(5);await expect(saveRoles).toBeDisabled();
   await selects.nth(0).selectOption('1');releaseRoleHints();
   await expect(panel.getByRole('complementary',{name:'Роли по частоте игр'})).toContainText('3 из 3 карт');
   await expect(selects.nth(0)).toHaveValue('1');
   for(let i=0;i<5;i++)await selects.nth(i).selectOption(String(i+1));
   await selects.nth(4).selectOption('1');await expect(saveRoles).toBeDisabled();
   await selects.nth(4).selectOption('5');await saveRoles.click();
   await expect(panel.getByRole('button',{name:'Изменить роли',exact:true})).toBeVisible();
   await expect(panel).toContainText('Сохранены пять аккаунтов · редакция 2');
   await expect(history).toContainText('редакция состава 2');
  }
 }
 await page.reload();
 await page.locator('article').filter({has:page.getByRole('heading',{name:'Синтетическая Alpha',exact:true})}).getByRole('button',{name:'Проверить пятёрку',exact:true}).click();
 await expect(page.getByRole('region',{name:'Ожидаемая пятёрка по сыгранным картам',exact:true})).toContainText('Сохранены пять аккаунтов · редакция 2');
 // A valid older provider binding must not populate the form over the account-based choice.
 const legacyState=await (await page.request.get('/api/v1/upcoming/70001/catalogue')).json(),at=new Date().toISOString();
 legacyState.teams[0].binding=RosterCatalogueBindingSchema.parse({providerTeamId:'74001',teamId:'99991',teamName:'Synthetic obsolete five',revision:1,recordedAt:at,usable:true,
   players:Array.from({length:5},(_,i)=>({providerPlayerId:String(75001+i),accountId:String(99901+i),playerId:String(99901+i),name:'Synthetic obsolete '+i,proMaps:0,identityStatus:'verified'})),
   source:{provider:'local',fetchedAt:at,payloadSha256:'c'.repeat(64),rosterFetchedAt:at,rosterSha256:legacyState.rosterSha256}});
 await page.route('**/api/v1/upcoming/70001/catalogue',route=>route.fulfill({json:legacyState}));
 await page.goto('/upcoming');await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 const panels=page.getByRole('region',{name:'Сохранённая пятёрка по картам',exact:true});await expect(panels).toHaveCount(2);
 // Owner roles saved in preparation must fill the match without another confirmation.
 await expect(panels.first()).toContainText('Сохранённая пятёрка и роли применены.');
 await expect(page.getByRole('article',{name:'Выбранный состав A'})).toContainText('Synthetic');
 await expect(page.getByRole('article',{name:'Выбранный состав A'})).not.toContainText('Synthetic obsolete');
 for(const [index,panel] of (await panels.all()).entries()){
  const selects=panel.getByRole('combobox');await expect(selects).toHaveCount(5);
  if(index===0){
   await expect(panel).toContainText('Сохранённая пятёрка и роли применены.');
   for(let i=0;i<5;i++)await expect(selects.nth(i)).toHaveValue(String(i+1));
   continue;
  }
  await expect(panel).toContainText('Роли применены автоматически по частоте pro-игр');
  for(let i=0;i<5;i++)await expect(selects.nth(i)).toHaveValue(String(i+1));
  await expect(panel).toContainText('редакция 1');
 }
 await expect(page.getByText('Пятёрки готовы для сравнения без подтверждения.',{exact:false})).toBeVisible();
 await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toHaveAttribute('aria-pressed','false');
 expect(roleWrites).toBe(1); // Alpha owner save only. Beta automatic roles do not forge owner confirmation.
 const betaDecisions=(await sql<{selection:{roles?:unknown}}> `SELECT selection FROM preparation_authority.account_five_selections WHERE provider_team_id='74002'`.execute(database.db)).rows;
 expect(betaDecisions).toHaveLength(1);expect(betaDecisions[0]!.selection.roles).toBeUndefined();
 await expect(page.getByRole('button',{name:'Сравнить выбранные пятёрки',exact:true})).toBeEnabled();
 for(const slot of ['A','B'])await expect(page.getByRole('article',{name:'Выбранный состав '+slot})).toContainText('Synthetic');
 // A delayed estimated-role response also preserves manual selection, without owner writes.
 const betaPath='**/teams/74002/catalogue/resolve-account-five';
 let releaseBeta!:()=>void,betaStarted!:()=>void;
 const betaDelayed=new Promise<void>(r=>{releaseBeta=r;}),betaCaptured=new Promise<void>(r=>{betaStarted=r;});
 await page.route(betaPath,async route=>{const response=await route.fetch();betaStarted();await betaDelayed;await route.fulfill({response});});
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();await betaCaptured;
 await expect(panels.first()).toContainText('Сохранённая пятёрка и роли применены.');
 await page.getByText('Выбрать игроков для анализа одной карты',{exact:true}).click();
 const betaPicker=page.getByRole('region',{name:'B: игрок 1',exact:true});
 await betaPicker.getByRole('searchbox').fill('Synthetic Player 8');await betaPicker.getByRole('searchbox').press('Enter');
 await betaPicker.locator('button[data-catalog-id]').first().click();releaseBeta();
 await expect(panels.nth(1).getByText('Подготавливаем сохранённую пятёрку…',{exact:true})).not.toBeVisible();
 await expect(page.getByRole('article',{name:'Выбранный состав B'})).toContainText('Выбрано 1 / 5');
 expect(roleWrites).toBe(1);await page.unroute(betaPath);
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 await expect(panels.nth(1)).toContainText('Роли применены автоматически по частоте pro-игр');
 // A role swap must go to the account-based revision, without writing the legacy template.
 await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('5');
 const confirm=page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true});await expect(confirm).toBeEnabled();await confirm.click();
 await expect(confirm).toHaveAttribute('aria-pressed','true');
 const savedDecisions=(await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows;
 const writesBeforeReload=roleWrites;
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 await expect(panels.first().getByRole('combobox').first()).toHaveValue('5');
 await expect(page.getByText('Используются сохранённые пятёрки и роли. Повторное подтверждение не требуется.',{exact:true})).toBeVisible();
 expect(roleWrites).toBe(writesBeforeReload);
 // A stale saved decision must not fill a team or silently fall back to provider roles.
 const resolvePath='**/teams/74001/catalogue/resolve-account-five';let conflicts=0;
 await page.route(resolvePath,route=>{conflicts++;return route.fulfill({status:409,json:{error:{code:'ACCOUNT_FIVE_CHANGED',message:'Пятёрка изменилась. Перечитайте состав.'}}});});
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 await expect(panels.first().getByRole('alert')).toContainText('Перечитайте состав');
 await expect(page.getByRole('article',{name:'Выбранный состав A'})).toContainText('Выбрано 0 / 5');
 await expect(panels.nth(1)).toContainText('Сохранённая пятёрка и роли применены.');
 expect(conflicts).toBe(1);expect(roleWrites).toBe(writesBeforeReload);
 await page.unroute(resolvePath);
 await panels.first().getByRole('button',{name:'Перечитать ожидаемую пятёрку',exact:true}).click();
 await expect(page.getByText('Используются сохранённые пятёрки и роли. Повторное подтверждение не требуется.',{exact:true})).toBeVisible();
 // A delayed automatic response cannot replace a manual pick made in the meantime.
 let release!:()=>void,started!:()=>void;
 const delayed=new Promise<void>(r=>{release=r;}),captured=new Promise<void>(r=>{started=r;});
 await page.route(resolvePath,async route=>{const response=await route.fetch();started();await delayed;await route.fulfill({response});});
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 await captured;
 await page.getByText('Выбрать игроков для анализа одной карты',{exact:true}).click();
 const picker=page.getByRole('region',{name:'A: игрок 1',exact:true});
 await picker.getByRole('searchbox').fill('Synthetic Player 2');await picker.getByRole('searchbox').press('Enter');
 await picker.locator('button[data-catalog-id]').first().click();
 const picked=await picker.getByRole('status').getAttribute('data-selected-id');expect(picked).toBeTruthy();
 release();
 await expect(panels.first().getByText('Подготавливаем сохранённую пятёрку…',{exact:true})).not.toBeVisible();
 await expect(picker.getByRole('status')).toHaveAttribute('data-selected-id',picked!);
 await expect(page.getByRole('article',{name:'Выбранный состав A'})).toContainText('Выбрано 1 / 5');
 expect(roleWrites).toBe(writesBeforeReload);
 await page.unroute(resolvePath);
 await panels.first().getByRole('button',{name:'Использовать сохранённую пятёрку',exact:true}).click();
 await expect(panels.first()).toContainText('Сохранённая пятёрка и роли применены.');
 expect(roleWrites).toBe(writesBeforeReload);
 expect((await sql`SELECT * FROM preparation_authority.account_five_selections ORDER BY tournament_id,provider_team_id,revision`.execute(database.db)).rows).toEqual(savedDecisions);
 for(const table of ['provider_player_links','expected_roster_catalogue_bindings','owner_lineup_templates'])
  expect((await sql.raw('SELECT * FROM '+table).execute(database.db)).rows).toHaveLength(0);
 expect(errors).toEqual([]);
 await page.unrouteAll({behavior:'wait'});
});
