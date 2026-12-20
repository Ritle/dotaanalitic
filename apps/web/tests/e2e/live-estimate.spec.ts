import {syntheticPlayerHistory} from '../../../../tests/helpers/player-history';
import {test,expect,type Page} from '@playwright/test';
import {ScenarioSnapshotSchema} from '../../../../packages/contracts/src/index';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../../tests/helpers/roster-catalogue';
import {sql,IdentityRepository,FreshPageScheduleTargetRepository,RosterCatalogueRepository,Tier1ScopeRepository} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,cookie:string,csrf:string;
let ownerId:string;
let calls:string[],ambiguous:boolean,teamShift:number,historyAlias:boolean,partialTransfer:boolean;
const url='/api/v1/upcoming/70001/catalogue';
async function http(path:string,payload?:unknown){
 const response=await fetch('http://127.0.0.1:3151'+path,{method:payload===undefined?'GET':'POST',headers:{cookie,origin:'http://127.0.0.1:5179','x-csrf-token':csrf,'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})});
 const body=await response.text();return {statusCode:response.status,body,json:()=>JSON.parse(body)};
}
const post=(path:string,payload:unknown)=>http(path,payload);
test.beforeEach(async()=>{
 database=await testDatabase();password=randomBytes(24).toString('base64url');calls=[];ambiguous=false;teamShift=0;historyAlias=false;partialTransfer=false;
 ownerId=(await new AuthService(database.db).provision('synthetic-auto-roster',password)).id;
 const fixture=syntheticCatalogue(),players=fixture.players.map((p,i)=>({...p,name:`Synthetic Player ${String(i+1).padStart(2,'0')}`}));
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,playerHistoryProvider:()=>syntheticPlayerHistory({mode:'empty'}),catalogueProvider:async key=>{
   calls.push(key);if(key!=='registry')throw Error('Unexpected external search in automatic preparation');
   const rawBody=JSON.stringify(players.map((p,i)=>({...p,name:ambiguous&&(i===0||i===6)?'Synthetic Twin':p.name})));
   return {rawBody,source:{endpoint:'/proPlayers',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
  },pandascoreFetch:async source=>{
   if(!source.pathname.endsWith('/rosters')){const s=syntheticSchedule();s[0]!.opponents[1]!.opponent.id+=teamShift;return Response.json(s.map(m=>({...m,status:'running',scheduled_at:new Date(Date.now()-3600000).toISOString()})));}
   const r=syntheticRosters();r.rosters[1]!.id+=teamShift;if(partialTransfer)r.rosters[1]!.players[4]!.id+=1000;
   r.rosters.forEach((t,i)=>t.players.forEach((p,j)=>{const n=i*6+j;p.name=historyAlias&&n===0?'Synthetic disputed history':ambiguous&&(n===0||n===6)?'Synthetic Twin':players[n]!.name;}));return Response.json(r);
  }});
 await api.listen({host:'127.0.0.1',port:3151});
 const login=await fetch('http://127.0.0.1:3151/api/v1/auth/login',{method:'POST',headers:{origin:'http://127.0.0.1:5179','content-type':'application/json'},body:JSON.stringify({login:'synthetic-auto-roster',password})});
 cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');csrf=(await login.json()).csrfToken;
 await post('/api/v1/upcoming/refresh',{});await post('/api/v1/upcoming/tournaments/71001/refresh',{});
});
test.afterEach(async({page})=>{await page.goto('about:blank');await api?.close();await database?.close();});
async function open(page:Page,draft=false){
 await page.goto('/live');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Live — матчи сейчас →'}).click();
 if(draft)await page.getByRole('link',{name:'Открыть Draft Lab',exact:true}).click();
 else await page.getByRole('button',{name:'Оценить пятёрки',exact:true}).click();
}
const card=(page:Page,slot:string)=>page.getByRole('article',{name:'Выбранный состав '+slot,exact:true});

async function chooseFive(page:Page){
 await open(page);await expect(card(page,'B')).toContainText('Steam32 1007');
 for(let i=1;i<=5;i++)await card(page,'A').getByLabel(`Synthetic Player ${String(i).padStart(2,'0')} — в пятёрку A`,{exact:true}).check();
}
const confirm=(page:Page)=>page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true});
const role=(page:Page,slot:string,index=1)=>card(page,slot).getByRole('combobox',{name:`${slot}: роль игрока ${index}`,exact:true});


const estimate=(page:Page)=>page.getByRole('region',{name:'Условная оценка по пятёркам',exact:true});
const calculate=(page:Page)=>estimate(page).getByRole('button',{name:'Рассчитать условную оценку',exact:true});
test('Live opens the selected map draft in one click and saves its picks without a forecast',async({page})=>{
 test.setTimeout(120000);
 await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES (410,'synthetic_live','Synthetic Live Hero')`.execute(database.db);
 await open(page,true);
 await expect(page).toHaveURL(/\/live\/70001\/draft$/);
 await page.reload();
 const lab=page.getByRole('region',{name:'Драфт Live-карты'});
 await expect(lab.getByRole('group',{name:'Герои A · Синтетическая Alpha',exact:true})).toBeVisible();
 await expect(lab.getByRole('group',{name:'Герои B · Синтетическая Beta',exact:true})).toBeVisible();
 await expect(estimate(page)).toHaveCount(0);
 await lab.getByLabel('Номер карты').selectOption({label:'Карта 2'});
 await lab.getByLabel('A: герой роли 1',{exact:true}).selectOption('410');
 const save=lab.getByRole('button',{name:'Сохранить карту'});
 await expect(save).toBeDisabled();
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(0);
 await expect(card(page,'B')).toContainText('Steam32 1007');
 for(let i=1;i<=5;i++)await card(page,'A').getByLabel(`Synthetic Player ${String(i).padStart(2,'0')} — в пятёрку A`,{exact:true}).check();
 await confirm(page).click();
 await expect(save).toBeEnabled();
 await save.click();
 await expect(page).toHaveURL(/\/scenarios\/[a-f0-9-]+\/draft\?from=live$/);
 await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveValue('410');
 await expect(page.getByText('Синтетическая Alpha — Синтетическая Beta · Карта 2',{exact:true}).first()).toBeVisible();
 for(const table of ['prediction_runs','live_lineup_estimates','v1_schedule_targets'])expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
 await page.getByRole('link',{name:'← Live-матчи'}).click();
 await expect(page.getByRole('link',{name:'Открыть Draft Lab'})).toBeVisible();
});
test('Live full draft keeps ten distinct heroes, map identity and revisions after saving and reload',async({page})=>{
 test.setTimeout(120000);
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 for(let i=0;i<11;i++)await sql`INSERT INTO heroes(id,internal_name,localized_name)
   VALUES(${410+i},${'synthetic_live_'+i},${'Synthetic Live Hero '+i})`.execute(database.db);
 await open(page,true);
 await expect(page).toHaveURL(/\/live\/70001\/draft$/);
 const lab=page.getByRole('region',{name:'Драфт Live-карты',exact:true});
 await lab.getByLabel('Номер карты').selectOption({label:'Карта 2'});
 await lab.getByLabel('A: герой роли 1',{exact:true}).selectOption('410');
 await expect(lab.getByLabel('B: герой роли 1',{exact:true}).locator('option[value="410"]')).toHaveJSProperty('disabled',true);
 for(let i=1;i<10;i++)await lab.getByLabel(`${i<5?'A':'B'}: герой роли ${i%5+1}`,{exact:true}).selectOption(String(410+i));
 const save=lab.getByRole('button',{name:'Сохранить карту',exact:true});
 await expect(save).toBeDisabled();
 for(let i=1;i<=5;i++)await card(page,'A').getByLabel(`Synthetic Player ${String(i).padStart(2,'0')} — в пятёрку A`,{exact:true}).check();
 await confirm(page).click();await expect(save).toBeEnabled();await save.click();
 await expect(page).toHaveURL(/\/scenarios\/[a-f0-9-]+\/draft\?from=live$/);
 const id=page.url().match(/\/scenarios\/([a-f0-9-]+)/)![1]!;
 const read=async()=>{const r=await page.request.get('/api/v1/scenarios/'+id);expect(r.ok()).toBe(true);return ScenarioSnapshotSchema.parse(await r.json());};
 const first=await read();
 expect(first.revision).toBe(1);expect(first.input.context.mapNumber).toBe(2);
 expect(first.input.draft!.assignments).toHaveLength(10);
 expect(new Set(first.input.draft!.assignments.map(p=>p.heroId)).size).toBe(10);
 const controls=page.getByRole('complementary',{name:'Действия карты',exact:true});
 await expect(controls).toContainText('Драфт заполнен: 10 разных героев');
 const status=page.getByRole('region',{name:'Статус прогноза после драфта',exact:true});
 await expect(status).toContainText('Модель ещё не прошла независимую проверку');
 await expect(status).not.toContainText('%');
 await page.getByLabel('B: герой роли 5',{exact:true}).selectOption('420');
 const pendingSave=controls.locator('[data-draft-step="save"]');
 await expect(pendingSave).toContainText('Есть правки. Сохраните новую редакцию карты.');
 await pendingSave.getByRole('button',{name:'Перейти к сохранению',exact:true}).click();
 await expect(controls.getByRole('button',{name:'Сохранить карту',exact:true})).toBeFocused();
 await controls.getByRole('button',{name:'Сохранить карту',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
 const saved=await read();
 expect(saved.revision).toBe(2);
 expect(saved.input.lineupA).toEqual(first.input.lineupA);expect(saved.input.lineupB).toEqual(first.input.lineupB);
 expect(saved.input.cutoffAt).toBe(first.input.cutoffAt);expect(saved.input.context).toEqual(first.input.context);
 expect(saved.input.draft!.assignments.find(p=>p.teamSlot==='B'&&p.rolePos===5)!.heroId).toBe(420);
 await page.reload();
 await expect(page.getByLabel('B: герой роли 5',{exact:true})).toHaveValue('420');
 await expect(controls).toContainText('Драфт заполнен: 10 разных героев');
 await expect(status).toContainText('Модель ещё не прошла независимую проверку');
 expect(await read()).toEqual(saved);
 expect((await sql`SELECT id FROM scenarios`.execute(database.db)).rows).toHaveLength(1);
 for(const table of ['prediction_runs','live_lineup_estimates','v1_schedule_targets'])
   expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
 expect(errors).toEqual([]);
});

test('Live prepares five, checks acknowledgement, saves conditional result and reopens without another write',async({page})=>{
 test.setTimeout(120000);
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await chooseFive(page);await confirm(page).click();await expect(confirm(page)).toHaveAttribute('aria-pressed','true');
 await expect(calculate(page)).toBeDisabled();await estimate(page).getByLabel('Понимаю: это сравнение пятёрок без учёта текущей игры',{exact:true}).check();
 const attempts:string[]=[];
 await page.route('**/api/v1/live/70001/estimates',async route=>{if(route.request().method()!=='POST'){await route.continue();return;}attempts.push(route.request().postData()!);if(attempts.length===1){await route.fetch();await route.abort('failed');}else await route.continue();});
 await calculate(page).click();await expect(estimate(page).getByRole('alert')).toBeVisible();
 await estimate(page).getByRole('button',{name:'Повторить условную оценку',exact:true}).click();
 await expect(estimate(page).getByRole('article',{name:'Сохранённая условная оценка',exact:true})).toContainText('Нет активной проверенной модели');
 expect(attempts).toHaveLength(2);expect(attempts[0]).toBe(attempts[1]);
 expect((await sql`SELECT * FROM live_lineup_estimates`.execute(database.db)).rows).toHaveLength(1);
 for(const table of ['scenarios','prediction_runs','v1_runtime_snapshots','v1_schedule_targets'])expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
 await page.setViewportSize({width:360,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await estimate(page).screenshot({path:'.tools/live-estimate-mobile.png'});
 await page.reload();await page.getByRole('button',{name:'Оценить пятёрки',exact:true}).click();
 await expect(estimate(page).getByRole('article',{name:'Сохранённая условная оценка',exact:true})).toBeVisible();expect(attempts).toHaveLength(2);expect(errors).toEqual([]);
});
