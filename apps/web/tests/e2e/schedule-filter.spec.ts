import {test,expect,type Page} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {UpcomingMatch} from '../../../../packages/contracts/src/index';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedTargetCatalog,publishTargetSchedule,syntheticTargetMatch} from '../../../../tests/helpers/schedule-target';
import {sql} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
import playoffReport from '../../../../docs/evidence/dl30-playoff-organization-review-20261208.json' with {type:'json'};
const eventA='9007199254740992',eventB='9007199254740993',eventPast='77',eventUnknown='79';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,providerCalls:number;
let snapshot:Awaited<ReturnType<typeof publishTargetSchedule>>;
const filter=(page:Page)=>page.getByLabel('Турнир в сохранённом расписании',{exact:true});
const panel=(page:Page)=>page.getByRole('region',{name:'Ожидаемые составы',exact:true});
function match(id:string,event:string,label:string,extra:Partial<UpcomingMatch>={}):UpcomingMatch{
 return syntheticTargetMatch({providerMatchId:id,name:label,scheduledAt:'2099-01-02T00:00:00.000Z',
  tournament:{providerTournamentId:event,name:'Synthetic shared stage'},league:{providerLeagueId:'72',name:'Synthetic shared league '+('длинное название '.repeat(8))},
  opponents:[{providerTeamId:'74',name:label},{providerTeamId:'75',name:'Synthetic rival'}],...extra});
}
const rows=()=>[match('1001',eventA,'Synthetic A1'),match('1002',eventA,'Synthetic A2',{scheduledAt:null}),
 match('1003',eventB,'Synthetic B1'),match('1004',eventPast,'Synthetic past',{scheduledAt:'2020-01-01T00:00:00.000Z'}),
 match('1005',eventA,'Synthetic running',{status:'running'}),match('1006',eventUnknown,'Synthetic unnamed',{
  tournament:{providerTournamentId:eventUnknown,name:null},league:{providerLeagueId:'73',name:null}})];
test.beforeEach(async({page})=>{
 database=await testDatabase();await seedTargetCatalog(database.db);snapshot=await publishTargetSchedule(database.db,rows());providerCalls=0;
 const password=randomBytes(24).toString('base64url');await new AuthService(database.db).provision('synthetic-filter-browser',password);
 for(const [id,name] of [[eventA,'Synthetic A-only-player'],[eventB,'Synthetic B-only-player']]){
  const payload={data:[{providerTeamId:'74',name:'Synthetic team',players:[{providerPlayerId:'100',name}]}],source:{...snapshot.snapshot.source,
   endpoint:`/tournaments/${id}/rosters`}};
  await sql`INSERT INTO upcoming_source_cache(cache_key,payload,expires_at) VALUES(${'tournament:'+id},${JSON.stringify(payload)}::jsonb,clock_timestamp()+interval '5 minutes')`.execute(database.db);
 }
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:'synthetic-filter-token'}),
  {db:database.db,logger:false,catalogueProvider:async()=>{throw Error('Synthetic catalogue unavailable');},pandascoreFetch:async()=>{providerCalls++;throw Error('Unexpected synthetic provider request');}});
 await api.listen({host:'127.0.0.1',port:3151});await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-filter-browser');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Предстоящие матчи →',exact:true}).click();
 await expect(filter(page)).toBeEnabled();
});
test.afterEach(async()=>{await api?.close();await database?.close();});
async function unchanged(){
 const stored=(await sql<{snapshot_sha256:string}>`SELECT snapshot_sha256 FROM upcoming_source_observations WHERE id=${snapshot.id}::bigint`.execute(database.db)).rows[0];
 expect(stored?.snapshot_sha256).toBe(snapshot.sha);expect(providerCalls).toBe(0);
 for(const table of ['scenarios','prediction_runs','v1_schedule_targets'])expect((await sql`SELECT 1 FROM ${sql.table(table)}`.execute(database.db)).rows).toHaveLength(0);
}
test('filters by distinct BIGINT provider IDs despite identical names, preserves unknown time and reports bounded counts',async({page})=>{
 await expect(page.getByText(/В ответе: 6 · Предстоящих на странице: 4 · Показано: 4/)).toBeVisible();
 await expect(filter(page).locator(`option[value="${eventA}"]`)).toHaveCount(1);await expect(filter(page).locator(`option[value="${eventB}"]`)).toHaveCount(1);
 await filter(page).selectOption(eventA);await expect(page.getByRole('button',{name:'Выбрать',exact:true})).toHaveCount(2);
 await expect(filter(page).locator('option:checked')).toHaveText(new RegExp(`^PandaScore #${eventA} · `));
 await expect(page.getByText(`Выбранный турнир: PandaScore #${eventA}.`,{exact:true})).toBeVisible();
 await expect(page.getByRole('row').filter({hasText:'Synthetic B1'})).toHaveCount(0);await expect(page.getByText('Время не объявлено',{exact:true})).toBeVisible();
 await expect(page.getByText(/Предстоящих на странице: 4 · Показано: 2/)).toBeVisible();
 await page.screenshot({path:'test-results/schedule-filter-desktop.png',fullPage:true});
 await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:'test-results/schedule-filter-mobile.png',fullPage:true});
 await filter(page).selectOption(eventB);await expect(page.getByRole('button',{name:'Выбрать',exact:true})).toHaveCount(1);
 await expect(page.getByRole('row').filter({hasText:'Synthetic B1'})).toBeVisible();
 await filter(page).selectOption(eventUnknown);await expect(page.getByRole('row').filter({hasText:'Synthetic unnamed'})).toBeVisible();
 await expect(filter(page).locator('option:checked')).toContainText('Турнир без названия');
 await filter(page).selectOption(eventPast);await expect(page.getByText('На этой странице нет предстоящих встреч выбранного турнира.',{exact:false})).toBeVisible();
 await expect(page.getByRole('button',{name:'Выбрать',exact:true})).toHaveCount(0);await expect(page.getByText(/не на полный календарь/)).toBeVisible();
 await filter(page).selectOption('');await expect(page.getByRole('button',{name:'Выбрать',exact:true})).toHaveCount(4);await unchanged();
});
test('changing event clears the selected meeting and unsaved manual choices even if the same meeting is selected again',async({page})=>{
 await filter(page).selectOption(eventA);await page.getByRole('button',{name:'Выбрать',exact:true}).first().click();
 await panel(page).getByText('Выбрать игроков для анализа одной карты',{exact:true}).click();
 for(const [slot,id] of [['A','11'],['B','22']]){
  const picker=page.getByRole('region',{name:`Команда ${slot} в локальной базе`,exact:true}),input=picker.getByRole('searchbox');
  await input.fill(id!);await input.press('Enter');await picker.locator(`button[data-catalog-id="${id}"]`).click();
 }
 await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toBeDisabled();
 await filter(page).selectOption(eventB);await expect(panel(page)).toHaveCount(0);
 await filter(page).selectOption(eventA);await expect(panel(page)).toHaveCount(0);await page.getByRole('button',{name:'Выбрать',exact:true}).first().click();
 await panel(page).getByText('Выбрать игроков для анализа одной карты',{exact:true}).click();
 await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toHaveAttribute('aria-pressed','false');
 await expect(panel(page).getByRole('searchbox',{name:'Команда A в локальной базе',exact:true})).toHaveValue('');await unchanged();
});
test('a late roster response for the former event cannot replace the newly selected event',async({page})=>{
 let release:()=>void=()=>{},seen:()=>void=()=>{},finish:()=>void=()=>{};
 const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>seen=r),finished=new Promise<void>(r=>finish=r);
 await page.route(`**/api/v1/upcoming/tournaments/${eventA}`,async route=>{
  const response=await route.fetch();seen();await gate;await route.fulfill({response}).catch(()=>{}).finally(finish);
 });
 try{
  await filter(page).selectOption(eventA);await page.getByRole('button',{name:'Выбрать',exact:true}).first().click();await started;
  await filter(page).selectOption(eventB);await expect(panel(page)).toHaveCount(0);await page.getByRole('button',{name:'Выбрать',exact:true}).click();
  await expect(panel(page)).toContainText('Synthetic B-only-player');release();await finished;
  await expect(panel(page)).not.toContainText('Synthetic A-only-player');await expect(panel(page).getByRole('heading',{level:2})).toHaveText('Synthetic B1');
 }finally{release();}
 await unchanged();
});
test('cache refresh retains a missing event filter instead of silently showing all meetings and closes old selection',async({page})=>{
 await filter(page).selectOption(eventA);await page.getByRole('button',{name:'Выбрать',exact:true}).first().click();await expect(panel(page)).toBeVisible();
 // Simulate another capture publishing a new first page. The fresh cache makes POST read it without provider calls.
 await publishTargetSchedule(database.db,[rows()[2]!]);
 await page.getByRole('button',{name:'Обновить расписание',exact:true}).click();
 await expect(filter(page)).toHaveValue(eventA);await expect(filter(page).locator('option:checked')).toContainText('отсутствует на странице');
 await expect(page.getByText(/В ответе: 1 · Предстоящих на странице: 1 · Показано: 0/)).toBeVisible();await expect(panel(page)).toHaveCount(0);
 await expect(page.getByText('На этой странице нет предстоящих встреч выбранного турнира.',{exact:false})).toBeVisible();
 await filter(page).selectOption('');await expect(page.getByRole('row').filter({hasText:'Synthetic B1'})).toBeVisible();await unchanged();
});
test('shows reviewed BLAST team IDs even when the stage is absent from the schedule',async({page})=>{
 await page.goto('/tournament-rosters/'+eventA);
 await page.getByText('Проверенные игровые ID по турнирам',{exact:true}).click();
 const select=page.getByLabel('Этап со сверенными картами');
 await select.selectOption('22472');
 const table=page.getByRole('table').filter({has:page.getByRole('rowheader',{name:'Team Liquid',exact:true})});
 await expect(table.getByRole('rowheader')).toHaveCount(6);
 const row=table.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Team Liquid',exact:true})});
 await expect(row.getByRole('link',{name:'2163',exact:true})).toHaveAttribute('href','https://www.opendota.com/teams/2163');
 await expect(row.getByRole('link',{name:'9110755125'})).toHaveAttribute('href','https://www.opendota.com/matches/9110755125');
 await select.selectOption('22545');
 await expect(table.getByRole('rowheader')).toHaveCount(24);
 await unchanged();
});
test('owner can use the archived Wallachia roster after the event leaves the schedule',async({page})=>{
 await page.goto('/tournament-rosters/'+eventA);
 const open=async()=>{
  await page.getByText('Проверенные игровые ID по турнирам',{exact:true}).click();
  await page.getByLabel('Этап со сверенными картами').selectOption('21967');
 };
 await open();
 const row=page.getByRole('row').filter({has:page.getByRole('rowheader',{name:'PlayTime',exact:true})});
 await expect(row.getByRole('link',{name:'9009747865'})).toHaveAttribute('href','https://www.opendota.com/matches/9009747865');
 await row.getByRole('button',{name:'Применить только к этому этапу'}).click();
 await expect(row.getByText('Применено',{exact:true})).toBeVisible();
 const saved=await sql<{roster_sha256:string}>`SELECT roster_sha256 FROM stage_history_organizations WHERE tournament_id=21967 AND panda_team_id=137885 AND revoked_at IS NULL`.execute(database.db);
 expect(saved.rows).toEqual([{roster_sha256:'608f95ce994d9725afa70de575f51493869b9a8051252bf043b328c5b2a21a4b'}]);
 await page.reload();await open();
 await row.getByRole('button',{name:'Отменить привязку этапа'}).click();
 await expect(row.getByRole('button',{name:'Применить только к этому этапу'})).toBeEnabled();
 await unchanged();
});
test('reviews map links and applies or removes an organization for one stage',async({page})=>{
 const path=`**/api/v1/upcoming/tournaments/${eventA}/teams/74/catalogue/`;
 const proof={name:'Synthetic stage team',externalTeamId:'73003',leagueId:'500',matchIds:['990123','990124'],
  evidenceSha256:'c'.repeat(64),reviewedAt:'2024-01-02T00:00:00.000Z'};
 let decision:{decisionId:string;localTeamId:string}|null=null;
 await page.route(path+'prepare',async route=>{
  const response=await route.fetch();
  await route.fulfill({response,json:{...await response.json(),stageOrganization:{...proof,decision}}});
 });
 await page.route(path+'apply-stage-organization',async route=>{
  const body=route.request().postDataJSON();
  expect(body).toMatchObject({confirmedByOwner:true,externalTeamId:proof.externalTeamId,evidenceSha256:proof.evidenceSha256});
  decision={decisionId:body.requestId,localTeamId:'31'};
  await route.fulfill({json:{...proof,decision}});
 });
 await page.route(path+'reset-stage-organization',async route=>{
  expect(route.request().postDataJSON()).toEqual({decisionId:decision?.decisionId});
  decision=null;await route.fulfill({json:{status:'reset'}});
 });
 await page.goto('/tournament-rosters/'+eventA);
 const stage=page.getByRole('region',{name:'Игровая организация этапа'});
 for(const id of proof.matchIds)await expect(stage.getByRole('link',{name:'Карта '+id})).toHaveAttribute('href','https://www.opendota.com/matches/'+id);
 await stage.getByRole('button',{name:'Применить только к этому этапу'}).click();
 await expect(stage.getByRole('button',{name:'Отменить привязку этапа'})).toBeEnabled();
 await page.reload();
 await expect(stage.getByRole('status')).toContainText('используют этот ID');
 await stage.getByRole('button',{name:'Отменить привязку этапа'}).click();
 await expect(stage.getByRole('button',{name:'Применить только к этому этапу'})).toBeEnabled();
 await page.goto('/tournament-rosters/'+eventB);
 await expect(page.getByRole('heading',{name:'Synthetic team'})).toBeVisible();
 await expect(stage).toHaveCount(0);
});
const reviewedCardCases=[
 {label:'DreamLeague playoff',stage:playoffReport.stage,resetTeam:'139547',
  teams:playoffReport.teams.map(t=>({...t,maps:t.swissMapIds}))},
 {label:'EPL Masters Group A',stage:'22590',resetTeam:'137540',teams:[
  {fixture:'1859677',panda:'137540',native:'9948367',name:'Spirit Academy',maps:['9127819434']},
  {fixture:'1859677',panda:'128357',native:'10164236',name:'PuckChamp',maps:['9127819434']}
 ]}
];
for(const {label,stage,teams,resetTeam} of reviewedCardCases){
test(`confirms ${label} IDs through individual team cards and keeps decisions stage-specific`,async({page})=>{
 const pairs=Map.groupBy(teams,team=>team.fixture);
 await publishTargetSchedule(database.db,Array.from(pairs,([id,teams])=>match(id,stage,'Synthetic stage',{
  opponents:teams.map(team=>({providerTeamId:team.panda,name:team.name}))
 })));
 // Synthetic roster observations exercise the normal read and owner-confirmation endpoints.
 const roster={source:{...snapshot.snapshot.source,endpoint:`/tournaments/${stage}/rosters`},
  data:teams.map(team=>({providerTeamId:team.panda,name:team.name,players:[]}))};
 await sql`INSERT INTO upcoming_source_cache(cache_key,payload,expires_at)
  VALUES(${'tournament:'+stage},${JSON.stringify(roster)}::jsonb,clock_timestamp()+interval '5 minutes')`.execute(database.db);
 await page.goto('/tournament-rosters/'+stage);
 const cards=page.getByRole('region',{name:'Игровая организация этапа'});
 await expect(cards).toHaveCount(teams.length);
 await expect(cards.getByRole('button',{name:'Применить только к этому этапу'})).toHaveCount(teams.length);
 for(const [i,team] of teams.entries()){
  const card=cards.filter({has:page.getByRole('link',{name:team.name+' · '+team.native,exact:true})});
  for(const id of team.maps)await expect(card.getByRole('link',{name:'Карта '+id})).toHaveAttribute('href','https://www.opendota.com/matches/'+id);
  await card.getByRole('button',{name:'Применить только к этому этапу'}).click();
  await expect(card.getByRole('button',{name:'Отменить привязку этапа'})).toBeEnabled();
  await expect(cards.getByRole('button',{name:'Применить только к этому этапу'})).toHaveCount(teams.length-i-1);
 }
 await page.reload();
 await expect(cards.getByRole('button',{name:'Отменить привязку этапа'})).toHaveCount(teams.length);
 const saved=await sql<{stage:string;panda:string;native:string}>`SELECT tournament_id AS stage,panda_team_id AS panda,opendota_team_id AS native
  FROM stage_history_organizations WHERE revoked_at IS NULL`.execute(database.db);
 expect(saved.rows).toHaveLength(teams.length);
 for(const {panda,native} of teams)expect(saved.rows).toContainEqual({stage,panda,native});
 expect((await sql`SELECT 1 FROM tournament_history_organizations`.execute(database.db)).rows).toHaveLength(0);
 const team=teams.find(t=>t.panda===resetTeam)!;
 const resetCard=cards.filter({has:page.getByRole('link',{name:team.name+' · '+team.native,exact:true})});
 await resetCard.getByRole('button',{name:'Отменить привязку этапа'}).click();
 await expect(resetCard.getByRole('button',{name:'Применить только к этому этапу'})).toBeEnabled();
 expect((await sql`SELECT 1 FROM stage_history_organizations WHERE revoked_at IS NULL`.execute(database.db)).rows).toHaveLength(teams.length-1);
});
}
test('opens a dated tournament match at role review and handles a link to a running match',async({page})=>{
 await page.goto('/tournament-rosters/'+eventA);
 const card=page.locator('article').filter({has:page.getByRole('heading',{name:'Synthetic team',exact:true})});
 const action=card.getByRole('link',{name:'Проверить роли — Synthetic A1 — Synthetic rival',exact:true});
 await expect(action).toHaveAttribute('href','/upcoming?match=1001');
 await expect(card.getByText('Проверьте состав · Synthetic A1', {exact:true})).toBeVisible();
 await expect(card.getByText('Проверьте состав · Synthetic rival', {exact:true})).toBeVisible();
 await expect(card.getByRole('link',{name:/Проверить роли/})).toHaveCount(1);
 await action.click();
 await expect(page).toHaveURL(/\/upcoming\?match=1001$/);
 await expect(panel(page).getByRole('heading',{level:2})).toHaveText('Synthetic A1');
 await expect(panel(page).getByRole('region',{name:'Составы для сравнения',exact:true})).toBeFocused();
 await expect(page.getByRole('row').filter({hasText:'Synthetic A1'}).getByRole('button',{name:'Выбрать'})).toHaveAttribute('aria-pressed','true');
 await panel(page).getByRole('button',{name:'Закрыть встречу'}).click();
 await expect(page).toHaveURL(/\/upcoming$/);
 await expect(panel(page)).toHaveCount(0);
 await page.goto('/upcoming?match=1005');
 await expect(page.getByText('Встреча больше недоступна в предстоящем расписании.',{exact:true})).toBeVisible();
 await expect(panel(page)).toHaveCount(0);
 await page.getByRole('button',{name:'Закрыть ссылку'}).click();
 await expect(page).toHaveURL(/\/upcoming$/);
 await unchanged();
});
