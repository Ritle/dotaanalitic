import {test,expect,type Page} from '@playwright/test';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../../tests/helpers/roster-catalogue';
import {sql} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,cookie:string,csrf:string;
let calls:string[],ambiguous:boolean,teamShift:number,historyAlias:boolean,partialTransfer:boolean;
const url='/api/v1/upcoming/70001/catalogue';
async function http(path:string,payload?:unknown){
 const response=await fetch('http://127.0.0.1:3151'+path,{method:payload===undefined?'GET':'POST',headers:{cookie,origin:'http://127.0.0.1:5179','x-csrf-token':csrf,'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})});
 const body=await response.text();return {statusCode:response.status,body,json:()=>JSON.parse(body)};
}
const post=(path:string,payload:unknown)=>http(path,payload);
test.beforeEach(async()=>{
 database=await testDatabase();password=randomBytes(24).toString('base64url');calls=[];ambiguous=false;teamShift=0;historyAlias=false;partialTransfer=false;
 await new AuthService(database.db).provision('synthetic-auto-roster',password);
 const fixture=syntheticCatalogue(),players=fixture.players.map((p,i)=>({...p,name:`Synthetic Player ${String(i+1).padStart(2,'0')}`}));
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,catalogueProvider:async key=>{
   calls.push(key);if(key!=='registry')throw Error('Unexpected external search in automatic preparation');
   const rawBody=JSON.stringify(players.map((p,i)=>({...p,name:ambiguous&&(i===0||i===6)?'Synthetic Twin':p.name})));
   return {rawBody,source:{endpoint:'/proPlayers',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
  },pandascoreFetch:async source=>{
   if(!source.pathname.endsWith('/rosters')){const s=syntheticSchedule();s[0]!.opponents[1]!.opponent.id+=teamShift;return Response.json(s);}
   const r=syntheticRosters();r.rosters[1]!.id+=teamShift;if(partialTransfer)r.rosters[1]!.players[4]!.id+=1000;
   r.rosters.forEach((t,i)=>t.players.forEach((p,j)=>{const n=i*6+j;p.name=historyAlias&&n===0?'Synthetic disputed history':ambiguous&&(n===0||n===6)?'Synthetic Twin':players[n]!.name;}));return Response.json(r);
  }});
 await api.listen({host:'127.0.0.1',port:3151});
 const login=await fetch('http://127.0.0.1:3151/api/v1/auth/login',{method:'POST',headers:{origin:'http://127.0.0.1:5179','content-type':'application/json'},body:JSON.stringify({login:'synthetic-auto-roster',password})});
 cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');csrf=(await login.json()).csrfToken;
 await post('/api/v1/upcoming/refresh',{});await post('/api/v1/upcoming/tournaments/71001/refresh',{});
});
test.afterEach(async({page})=>{await page.close();await api?.close();await database?.close();});
async function open(page:Page){
 await page.goto('/upcoming');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Предстоящие матчи →'}).click();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
}
const card=(page:Page,slot:string)=>page.getByRole('article',{name:'Выбранный состав '+slot,exact:true});

async function chooseFive(page:Page){
 await open(page);await expect(card(page,'B')).toContainText('Steam32 1007');
 for(let i=1;i<=5;i++)await card(page,'A').getByLabel(`Synthetic Player ${String(i).padStart(2,'0')} — в пятёрку A`,{exact:true}).check();
}
const confirm=(page:Page)=>page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true});
const role=(page:Page,slot:string,index=1)=>card(page,slot).getByRole('combobox',{name:`${slot}: роль игрока ${index}`,exact:true});

async function prepareSaved(page:Page){await chooseFive(page);await role(page,'A').selectOption('4');await role(page,'B').selectOption('3');await confirm(page).click();await expect(confirm(page)).toHaveAttribute('aria-pressed','true');}
const template=(page:Page,slot:string)=>page.getByRole('region',{name:'Шаблон владельца '+slot,exact:true});
async function reopen(page:Page){await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();}

test('upcoming roles survive an unrelated general template and are visible in tournament preparation',async({page})=>{
 await prepareSaved(page);
 const scoped=(await sql<{team_id:string;lineup:{playerId:string;rolePos:number}[];scope:{tournamentId:string;providerTeamId:string;bindingRevision:number}}> `
  SELECT team_id,lineup,request->'scope' AS scope FROM owner_lineup_templates ORDER BY id`.execute(database.db)).rows;
 expect(scoped).toHaveLength(2);expect(scoped[0]!.scope.tournamentId).toBe('71001');
 const current=scoped[0]!;
 const general=await post(`/api/v1/teams/${current.team_id}/lineup-template`,{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,lineup:current.lineup.map(p=>({...p,rolePos:6-p.rolePos}))});
 expect(general.statusCode,general.body).toBe(200);
 const prepared=await post(`/api/v1/upcoming/tournaments/71001/teams/${current.scope.providerTeamId}/catalogue/prepare`,{});
 expect(prepared.statusCode,prepared.body).toBe(200);
 expect(prepared.json()).toMatchObject({roleReadiness:'confirmed',confirmedRoles:current.lineup});
 await reopen(page);await expect(role(page,'A')).toHaveValue('4');await expect(role(page,'B')).toHaveValue('3');await expect(confirm(page)).toHaveAttribute('aria-pressed','true');
 const saved=(await http(`/api/v1/teams/${current.team_id}/lineup-template`)).json().current;
 expect(saved).toEqual(general.json());
 expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(3);
 await page.goto('/tournament-rosters/71001');
 const team=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Alpha',exact:true})});
 await expect(team).toContainText('Роли пятёрки подтверждены');
 await team.getByRole('button',{name:'Изменить роли',exact:true}).click();
 const editor=team.getByRole('form');
 await expect(editor.getByRole('combobox').first()).toHaveValue('4');
 await editor.getByRole('combobox').first().selectOption('2');
 await editor.getByRole('button',{name:'Сохранить роли',exact:true}).click();
 await expect(editor).toHaveCount(0);
 await page.goto('/upcoming');await page.getByRole('button',{name:'Выбрать',exact:true}).click();
 await expect(role(page,'A')).toHaveValue('2');await expect(confirm(page)).toHaveAttribute('aria-pressed','true');
 expect((await http(`/api/v1/teams/${current.team_id}/lineup-template`)).json().current).toEqual(general.json());
 expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(4);
});

test('owner confirms once, reuses roles after reload and records only changed assignments with author/revision',async({page})=>{
 const writes:string[]=[];page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/lineup-template'))writes.push(r.url());});
 await prepareSaved(page);expect(writes).toHaveLength(2);await expect(template(page,'A')).toContainText('Подтвердил synthetic-auto-roster');
 await expect(template(page,'A')).toContainText('редакция 1');await expect(confirm(page)).toBeDisabled();await expect(confirm(page)).toHaveAttribute('aria-pressed','true');expect(writes).toHaveLength(2);
  await page.getByRole('button',{name:'Обновить расписание',exact:true}).click();
  await expect(page.getByRole('button',{name:'Обновить расписание',exact:true})).toBeEnabled();
  await expect(role(page,'A')).toHaveValue('4');await expect(role(page,'B')).toHaveValue('3');
  await expect(confirm(page)).toHaveAttribute('aria-pressed','true');expect(writes).toHaveLength(2);
 await reopen(page);await expect(role(page,'A')).toHaveValue('4');await expect(role(page,'B')).toHaveValue('3');await expect(confirm(page)).toHaveAttribute('aria-pressed','true');
 const forecast=page.getByRole('region',{name:'Прогноз всей встречи'});
 await expect(forecast).toContainText('Победитель встречи · BO3');
 await expect(forecast).toContainText('В локальном реестре пока нет подтверждённой версии игры.');
 await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro)
  VALUES (88001,now()-interval '2 hours',60,true,true)`.execute(database.db);
 await sql`INSERT INTO reviewed_map_patch VALUES (88001,'Synthetic replay',1,repeat('c',64),now(),'test')`.execute(database.db);
 await reopen(page);
 await expect(forecast).toContainText('Synthetic replay · версия по реплею');
 await expect(forecast.getByRole('table')).toHaveCount(2);
 await expect(forecast.locator('tbody tr')).toHaveCount(10);
 expect(writes).toHaveLength(2);
 await role(page,'A').selectOption('2');await confirm(page).click();await expect(confirm(page)).toHaveAttribute('aria-pressed','true');expect(writes).toHaveLength(3);await expect(template(page,'A')).toContainText('редакция 2');
 expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(3);
 await page.setViewportSize({width:360,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.getByRole('region',{name:'Составы для сравнения',exact:true}).screenshot({path:'test-results/owner-lineup-templates-mobile.png'});
});

test('a replacement cannot overwrite the general template or reuse a different registration',async({page})=>{
 await prepareSaved(page);await sql`INSERT INTO players(id,nickname) VALUES(990999,'Synthetic Replacement')`.execute(database.db);
 await page.getByRole('button',{name:'Изменить игроков и роли',exact:true}).click();
 const picker=page.getByRole('region',{name:'A: игрок 1',exact:true});await picker.getByRole('button',{name:'Заменить',exact:true}).click();await picker.getByRole('searchbox').fill('990999');await picker.getByRole('searchbox').press('Enter');await picker.locator('button[data-catalog-id="990999"]').click();
 await expect(confirm(page)).toHaveAttribute('aria-pressed','false');
 await confirm(page).click();await expect(template(page,'A')).toContainText('Обновите составы');await expect(confirm(page)).toHaveAttribute('aria-pressed','false');
 expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(2);
 // The unchanged registration still restores its own reviewed five and roles.
 await reopen(page);await expect(confirm(page)).toHaveAttribute('aria-pressed','true');await expect(role(page,'A')).toHaveValue('4');
});

test('manual roles survive a late template response',async({page})=>{
 await prepareSaved(page);let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let held=false;
 await page.route('**/api/v1/teams/*/lineup-template*',async route=>{
  if(route.request().method()==='GET'&&!held){held=true;const response=await route.fetch();started();await gate;await route.fulfill({response});}else await route.continue();
 });
 await reopen(page);await entered;await role(page,'A').selectOption('5');release();await expect(template(page,'A')).toContainText('редакция 1');await expect(role(page,'A')).toHaveValue('5');await expect(confirm(page)).toHaveAttribute('aria-pressed','false');
});

test('registry delivery status distinguishes retry, current revisions and separate roles',async({page})=>{
 let response:unknown={state:'retry',verifiedAt:null,items:[]};
 await page.route('**/api/v1/lineup-sync',route=>route.fulfill({json:response}));
 await prepareSaved(page);
 await expect(template(page,'A')).toContainText('Отправка на VPS повторится автоматически.');
 const rows=(await sql<{teamId:string;providerTeamId:string;bindingRevision:number;roleRevision:number;tournamentId:string}>`
   SELECT b.team_id::text AS "teamId",b.provider_team_id AS "providerTeamId",b.revision AS "bindingRevision",t.revision AS "roleRevision",t.request#>>'{scope,tournamentId}' AS "tournamentId"
   FROM expected_roster_catalogue_bindings b JOIN owner_lineup_templates t ON t.team_id=b.team_id
 `.execute(database.db)).rows;
 expect(rows).toHaveLength(2);
 response={state:'synced',verifiedAt:new Date().toISOString(),items:rows.map(r=>({...r,state:'full',roleRevision:0}))};
 await expect(template(page,'A')).toContainText('Редакции различаются.');
 response={state:'synced',verifiedAt:new Date().toISOString(),items:rows.map(r=>({...r,state:'full'}))};
 await expect(template(page,'A')).toContainText('Передано в реестр VPS');
 response={state:'synced',verifiedAt:new Date().toISOString(),items:rows.map(r=>({...r,state:'separate'}))};
 await expect(template(page,'A')).toContainText('для другой пятёрки переданы в реестр VPS раздельно');
});

test('template409 retains manual roles and reread allows a new explicit confirmation',async({page})=>{
 await prepareSaved(page);let failed=false;
 await page.route('**/api/v1/teams/*/lineup-template',route=>{if(route.request().method()==='POST'&&!failed){failed=true;return route.fulfill({status:409,json:{error:{code:'LINEUP_TEMPLATE_CONFLICT',message:'synthetic revision conflict',requestId:'synthetic-template'}}});}return route.continue();});
 await role(page,'A').selectOption('2');await confirm(page).click();await expect(page.getByText('Общее подтверждение не выполнено.',{exact:false})).toBeVisible();await expect(confirm(page)).toHaveAttribute('aria-pressed','false');await expect(role(page,'A')).toHaveValue('2');
 await expect(confirm(page)).toBeDisabled();await template(page,'A').getByRole('button',{name:'Перечитать шаблон A',exact:true}).click();await expect(confirm(page)).toBeEnabled();await confirm(page).click();await expect(confirm(page)).toHaveAttribute('aria-pressed','true');await expect(role(page,'A')).toHaveValue('2');
});

test('reserved user role sees owner assignments without editing controls or automatic writes',async({page})=>{
 await prepareSaved(page);await sql`UPDATE app_users SET account_role='user'`.execute(database.db);
 const writes:string[]=[];page.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
 await reopen(page);await expect(role(page,'A')).toHaveValue('4');for(const slot of ['A','B'])for(let i=1;i<=5;i++)await expect(role(page,slot,i)).toBeDisabled();
 await expect(confirm(page)).toHaveCount(0);await expect(page.getByRole('button',{name:'Изменить игроков и роли',exact:true})).toHaveCount(0);await expect(template(page,'A')).toContainText('Просмотр назначений владельца');expect(writes).toEqual([]);
 const team=(await sql<{team_id:string}>`SELECT team_id::text FROM owner_lineup_templates ORDER BY id LIMIT 1`.execute(database.db)).rows[0]!.team_id;
 const denied=await post('/api/v1/teams/'+team+'/lineup-template',{requestId:randomUUID(),expectedRevision:1,confirmedByOwner:true,lineup:[]});expect(denied.statusCode).toBe(403);expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(2);
});

test('leaving during template lookup cannot start a template write for a disposed page',async({page})=>{
 let release!:()=>void,started!:()=>void,finished!:()=>void;
 const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r),done=new Promise<void>(r=>finished=r);let held=false,writes=0;
 await page.route('**/api/v1/teams/*/lineup-template*',async route=>{
  if(route.request().method()==='GET'&&!held){held=true;const response=await route.fetch();started();await gate;await route.fulfill({response}).catch(()=>undefined);finished();}else{if(route.request().method()==='POST')writes++;await route.continue();}
 });
 await chooseFive(page);await confirm(page).click();await entered;await page.goto('/');release();await done;
 await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
 expect(writes).toBe(0);expect((await sql`SELECT id FROM owner_lineup_templates`.execute(database.db)).rows).toHaveLength(0);
});
