import {syntheticPlayerHistory} from '../../../../tests/helpers/player-history';
import {syntheticHistoryProvider} from '../../../../tests/helpers/history-refresh';
import {test,expect,type Page} from '@playwright/test';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {syntheticSchedule,syntheticRosters,scheduleToken} from '../../../../tests/helpers/upcoming';
import {syntheticCatalogue} from '../../../../tests/helpers/roster-catalogue';
import {sql,IdentityRepository} from '../../../../packages/db/src/index';
import {ArchiveEvidenceClient,createHistoryQueue,registerHistoryWorker,HISTORY_QUEUE} from '../../../../packages/ingestion/dist/index.js';
import {buildApp} from '../../../api/src/app';
import {readTournamentReviewList} from '../../../api/src/modules/upcoming/catalogue-service';
import {accountEvidence} from '../../../api/src/modules/upcoming/account-evidence';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,cookie:string,csrf:string;
let calls:string[],ambiguous:boolean,teamShift:number,historyAlias:boolean,partialTransfer:boolean;
const url='/api/v1/upcoming/70001/catalogue';
let usePersonas=false,overlappingEntrants=false,missingProfile=false,professionalNames=false;
async function http(path:string,payload?:unknown){
 const response=await fetch('http://127.0.0.1:3151'+path,{method:payload===undefined?'GET':'POST',headers:{cookie,origin:'http://127.0.0.1:5179','x-csrf-token':csrf,'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})});
 const body=await response.text();return {statusCode:response.status,body,json:()=>JSON.parse(body)};
}
const post=(path:string,payload:unknown)=>http(path,payload);
test.beforeEach(async()=>{
 usePersonas=false;overlappingEntrants=false;missingProfile=false;professionalNames=false;
 database=await testDatabase();password=randomBytes(24).toString('base64url');calls=[];ambiguous=false;teamShift=0;historyAlias=false;partialTransfer=false;
 await new AuthService(database.db).provision('synthetic-auto-roster',password);
 const fixture=syntheticCatalogue(),players=fixture.players.map((p,i)=>({...p,name:`Synthetic Player ${String(i+1).padStart(2,'0')}`}));
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{
  db:database.db,logger:false,playerHistoryProvider:()=>syntheticPlayerHistory({mode:'empty'}),catalogueProvider:async key=>{
   calls.push(key);
   if(key==='player:199222238'){
    const rawBody=JSON.stringify({profile:{account_id:199222238,steamid:String(76561197960265728n+199222238n),name:null,personaname:'Synthetic Alias'}});
    return {rawBody,source:{endpoint:'/players/199222238',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
   }
   if(key==='map:920099'){
    const rawBody=JSON.stringify({match_id:920099,start_time:1700000000,duration:1800,radiant_win:true,
     dire_team_id:72,dire_team:{team_id:72,name:'Synthetic Beta'},
     players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:123+i,account_id:i===0?0:i===9?199:1002+i,
      hero_id:i+1,personaname:i===9?'Different nick':players[i+1]!.name})).reverse()});
    return {rawBody,source:{endpoint:'/matches/920099',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
   }
   if(key==='player:199'&&missingProfile){
    const rawBody=JSON.stringify({profile:{account_id:199,steamid:String(76561197960265728n+199n),name:null,personaname:'Synthetic Player 11'}});
    return {rawBody,source:{endpoint:'/players/199',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
   }
   if(key==='player:199')return fixture.provider(key);
   if(key==='team:311'){
    const rawBody=JSON.stringify({team_id:311,name:'Second'});
    return {rawBody,source:{endpoint:'/teams/311',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
   }
   if(key!=='registry')throw Error('Unexpected external search in automatic preparation');
   const rawBody=JSON.stringify(players.filter(p=>!missingProfile||p.account_id!==1011).map((p,i)=>usePersonas&&(i===6||i===7)?
    {...p,name:'Archive '+p.account_id,personaname:p.name}:{...p,name:ambiguous&&(i===0||i===6)?'Synthetic Twin':p.name}));
   return {rawBody,source:{endpoint:'/proPlayers',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
  },qualifierGrids:()=>new ArchiveEvidenceClient({raw:async url=>{
   const id=url.searchParams.get('league_id');
   calls.push('qualifier-grid-'+id);
   return {status:200,headers:{},bytes:Buffer.from(JSON.stringify({info:{league_id:id},series_infos:id==='67890'?[{
    series_id:17,team_id_1:310,team_id_2:311,start_time:Date.parse('2026-10-01T11:00:00Z')/1000,match_ids:[107,108]}]:[]}))};
  }}),pandascoreFetch:async source=>{
   if(source.pathname==='/tournaments/71001/matches')return Response.json([{id:735,tournament_id:71001,status:'finished',
    begin_at:'2026-10-01T11:00:01Z',opponents:['First','Second'].map((name,i)=>({type:'Team',opponent:{id:74001+i,name}})),
    games:[1,2].map(position=>({position,id:710+position,status:'finished',forfeit:false}))}],{headers:{'x-total':'1'}});
   if(source.pathname==='/tournaments/71001')return Response.json({id:71001,name:'Playoffs',league:{name:'Example League'},
    serie:{season:'3',full_name:'China Closed Qualifier season 3'},videogame:{slug:'dota-2'},begin_at:'2026-10-01T10:00:13Z',end_at:'2026-10-02T00:00:42Z'});
   if(!source.pathname.endsWith('/rosters')){const s=syntheticSchedule();s[0]!.opponents[1]!.opponent.id+=teamShift;return Response.json(s);}
   const r=syntheticRosters();r.rosters[1]!.id+=teamShift;if(partialTransfer)r.rosters[1]!.players[4]!.id+=1000;
   r.rosters.forEach((t,i)=>t.players.forEach((p,j)=>{const n=i*6+j;p.name=historyAlias&&n===0?'Synthetic disputed history':ambiguous&&(n===0||n===6)?'Synthetic Twin':players[n]!.name;}));
   if(professionalNames){
    r.rosters[1]!.players[0]!.name='Dust';
    r.rosters[1]!.players[1]!.name='Emo';
   }
   if(overlappingEntrants){
    const alpha=r.rosters[0]!;
    r.rosters.push({...alpha,id:74003,name:'Third',players:alpha.players.slice(0,5)},
     {...alpha,id:74004,name:'Fourth',players:alpha.players.slice(0,4)});
    for(let i=5;i<=7;i++)r.rosters.push({id:74000+i,name:'Other '+i,players:alpha.players.slice(0,5).map(p=>({...p,id:p.id+100*i}))});
   }
   return Response.json(r);
  }});
 await api.listen({host:'127.0.0.1',port:3151});
 const login=await fetch('http://127.0.0.1:3151/api/v1/auth/login',{method:'POST',headers:{origin:'http://127.0.0.1:5179','content-type':'application/json'},body:JSON.stringify({login:'synthetic-auto-roster',password})});
 cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');csrf=(await login.json()).csrfToken;
 await post('/api/v1/upcoming/refresh',{});await post('/api/v1/upcoming/tournaments/71001/refresh',{});
});
test.afterEach(async()=>{await api?.close();await database?.close();});
async function open(page:Page){
 await page.goto('/upcoming');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Предстоящие матчи →'}).click();await page.getByRole('button',{name:'Выбрать',exact:true}).click();
}
const card=(page:Page,slot:string)=>page.getByRole('article',{name:'Выбранный состав '+slot,exact:true});
test('qualifier report refreshes after saving and revoking a team link',async({page})=>{
 test.setTimeout(60_000);
 await sql`INSERT INTO teams(opendota_team_id,name) VALUES(310,'Previous name'),(311,'Second')`.execute(database.db);
 const decision=async(panda:number,native:number)=>sql`INSERT INTO tournament_history_organizations
  (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
  SELECT id,${panda},${native},70000,repeat('1',64),ARRAY[1001,1002]::bigint[] FROM app_users WHERE login='synthetic-auto-roster'`.execute(database.db);
 await decision(74001,310);
 await decision(74002,311);
 await sql`INSERT INTO provider_reference_snapshots(provider,endpoint,adapter_version,payload_sha256,fetched_at,source_payload)
  VALUES('opendota','/leagues','synthetic',repeat('2',64),now(),
  '[{"leagueid":"12345","name":"Example League III China Qualifier"},{"leagueid":"67890","name":"Example League III China Qualifier"}]'::jsonb)`.execute(database.db);
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Составы турниров →'}).click();
 await page.getByText('Автосбор закрытой квалификации',{exact:true}).click();
 const choice=page.getByRole('radio',{name:/67890/});
 await expect(choice).toBeVisible();
 const league=page.getByLabel('Игровой ID лиги Dota');
 expect(calls.filter(c=>c.startsWith('qualifier-grid-'))).toEqual([]);
 await page.getByRole('button',{name:'Сверить по сыгранным встречам'}).click();
 const report=page.getByRole('region',{name:'Сверка игровых лиг'});
 await expect(report).toContainText('сетка Valve пуста',{timeout:15000});
 await expect(report).toContainText('Совпали 1 из 1 встреч · карт 2');
 await expect(report).toContainText('по подтверждённым ID обеих команд — 1');
 await expect(league).toHaveValue('');
 await choice.check();
 const beta=page.locator('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta',exact:true})});
 await beta.getByText('Неверная организация?',{exact:true}).click();
 await beta.getByRole('button',{name:'Отменить привязку'}).click();
 await expect(report).toContainText('Совпали 0 из 1 встреч · карт 0');
 await expect(report).toContainText('Сверка обновлена после изменения привязки.');
 await report.getByText('Причины расхождений',{exact:true}).click();
 const details=report.locator('details[open]');
 await expect(details).toBeVisible();
 await expect(details).toContainText(/Связь организации отозвана\s*· серии Valve 17\s*· встречи PandaScore 735/);
 await expect(details).toContainText(/Second\s*· игровой ID 311\s*· требуется уточнение/);
 const edit=details.getByRole('button',{name:'Редактировать организацию — Second'});
 await expect(details.getByRole('button',{name:/Редактировать организацию/})).toHaveCount(1);
 await edit.click();
 const editor=beta.getByText('Выбрать организацию вручную',{exact:true});
 await expect(editor).toBeFocused();
 const search=beta.getByRole('searchbox',{name:'Название или ID OpenDota'});
 await search.fill('311');
 await beta.getByRole('button',{name:'Найти в каталогах',exact:true}).click();
 await beta.getByRole('button',{name:'Second · ID 311'}).click();
 await beta.getByRole('button',{name:'Сохранить источник истории'}).click();
 await expect(report).toContainText('Совпали 1 из 1 встреч · карт 2');
 await expect(report).toContainText('Сверка обновлена после изменения привязки.');
 await expect(report.getByText('Причины расхождений',{exact:true})).toHaveCount(0);
 await page.route('**/closed-qualifier/check-brackets',route=>route.fulfill({status:503}),{times:1});
 await page.getByRole('button',{name:'Сверить по сыгранным встречам'}).click();
 await expect(page.getByText(/Показан предыдущий отчёт/)).toBeVisible();
 await expect(report).toContainText('Совпали 1 из 1 встреч · карт 2');
 await page.getByRole('button',{name:'Сверить по сыгранным встречам'}).click();
 await expect(page.getByText(/Показан предыдущий отчёт/)).toHaveCount(0);
 await expect(report).toHaveAttribute('aria-busy','false');
 const alpha=page.locator('article').filter({has:page.getByRole('heading',{name:'Синтетическая Alpha',exact:true})});
 await expect(alpha.getByRole('button',{name:'Отменить привязку'})).toBeHidden();
 expect(calls.filter(c=>c.startsWith('qualifier-grid-')).sort()).toEqual(['qualifier-grid-12345','qualifier-grid-67890']);
 await expect(league).toHaveValue('67890');
 await expect(page.getByRole('button',{name:'Подтвердить этап и включить автосбор'})).toBeDisabled();
});
test('owner connects archived regional qualifiers independently of the current schedule',async({page})=>{
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Составы турниров →'}).click();
 await page.getByText('Завершённые квалификации',{exact:true}).click();
 const selector=page.getByRole('combobox',{name:'Закрытый отбор',exact:true});
 await selector.selectOption('22193');
 await expect(page.getByText(/карт в проверенном списке: 32/)).toBeVisible();
 const enable=page.getByRole('button',{name:'Подключить проверенные карты'});
 await enable.click();await expect(page.getByText(/в очереди 32/)).toBeVisible();
 await selector.selectOption('22179');await enable.click();await expect(page.getByText(/в очереди 28/)).toBeVisible();
 await selector.selectOption('22193');await expect(page.getByText(/в очереди 32/)).toBeVisible();
 await page.getByRole('button',{name:'Отключить этап'}).click();await expect(enable).toBeVisible();
});
test('owner enables and disconnects automatic qualifier collection from the tournament page',async({page})=>{
 await sql`INSERT INTO provider_reference_snapshots(provider,endpoint,adapter_version,payload_sha256,fetched_at,source_payload)
  VALUES('opendota','/leagues','synthetic',repeat('1',64),now(),'[{"leagueid":"12345","name":"Example League Season 3 Qualifiers"}]'::jsonb)`.execute(database.db);
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Составы турниров →'}).click();
 await page.getByText('Автосбор закрытой квалификации',{exact:true}).click();
 await page.getByLabel('Название этапа и регион').fill('Синтетический закрытый отбор');
 await expect(page.getByLabel('Игровой ID лиги Dota')).toHaveValue('12345');
 await page.getByLabel('Ссылка на сетку').fill('https://example.test/bracket');
 await expect(page.getByLabel('Начало этапа UTC')).toHaveValue(/^2026-10-01T10:00:13/);
 await expect(page.getByLabel('Конец периода UTC, исключительно')).toHaveValue(/^2026-10-02T00:00:42/);
 const confirm=page.getByRole('button',{name:'Подтвердить этап и включить автосбор'});
 await expect(confirm).toBeDisabled();await page.getByLabel(/По сетке в этой игровой лиге/).check();await confirm.click();
 await expect(page.getByText(/Ожидает фоновой проверки · проверено карт 0/)).toBeVisible();
 await page.reload();await page.getByText('Автосбор закрытой квалификации',{exact:true}).click();
 await page.getByRole('button',{name:'Отключить этап'}).click();await expect(confirm).toBeVisible();
});
test('account evidence batches five candidates and counts only finished pro slots for the requested ID',async({page})=>{
 await sql`INSERT INTO players(id,nickname) VALUES(99001,'Synthetic observer')`.execute(database.db);
 await sql`INSERT INTO heroes(id,localized_name,internal_name) VALUES(99001,'Synthetic hero','synthetic_hero')`.execute(database.db);
 await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,source,ingest_state)
   SELECT n,clock_timestamp()-interval '1 day',60,true,n<>99002,'synthetic','accepted'
   FROM generate_series(99001,99003) n`.execute(database.db);
 await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id)
   SELECT n,128,'dire',99001,99001,CASE WHEN n=99003 THEN 200002 ELSE 1007 END
   FROM generate_series(99001,99003) n`.execute(database.db);
 const requests:string[][]=[];
 page.on('request',req=>{if(req.url().endsWith('/account-evidence'))requests.push(req.postDataJSON().accounts);});
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 const open=beta.getByRole('button',{name:'Проверить пятёрку'});
 await expect(open).toBeVisible();expect(requests).toEqual([]);
 const response=page.waitForResponse(r=>r.url().endsWith('/account-evidence'));
 await open.click();
 const result=await response;
 expect(result.status()).toBe(200);
 const picker=beta.getByRole('region',{name:'Аккаунт Synthetic Player 07'});
 await expect(picker).toContainText('Всего pro-карт 1');
 await expect(beta).toContainText('Список карт лиги пока пуст');
 expect(requests).toEqual([['1007','1008','1009','1010','1011']]);
 const path=new URL(result.url()).pathname;
 expect((await post(path,{accounts:['1007'],rosterSha256:'0'.repeat(64)})).statusCode).toBe(409);
 expect((await post(path,{accounts:['1007','1007'],rosterSha256:'0'.repeat(64)})).statusCode).toBe(400);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('account evidence shows league and separate history after a retry without changing selected IDs',async({page})=>{
 let attempts=0;
 await page.route('**/catalogue/account-evidence',async route=>{
  expect(route.request().postDataJSON().includeAppearances).toBe(true);
  if(++attempts===1)return route.fulfill({status:503,json:{}});
  const checkedAt='2026-01-03T00:00:00.000Z';
  await route.fulfill({json:{checkedAt,archive:'included',league:{checkedAt,status:'available',provider:'valve',maps:9,teamMaps:3},
   items:route.request().postDataJSON().accounts.map((accountId:string)=>({accountId,
    ...(accountId==='1007'?{appearances:[
     {source:'stage',provider:'valve',leagueId:'75',teamId:'51',maps:2,mapId:'91001',startedAt:'2026-01-02T08:00:00.000Z',fetchedAt:checkedAt},
     {source:'archive',provider:'opendota',leagueId:'62',teamId:'52',maps:3,mapId:'90001',startedAt:'2025-10-04T06:00:00.000Z',fetchedAt:checkedAt}
    ]}:{}),
    teamMaps:accountId==='1007'?2:0,otherLabel:accountId==='1008'?1:0,proMaps:7}))}});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Повторить сверку'}).click();
 const picker=beta.getByRole('region',{name:'Аккаунт Synthetic Player 07'});
 await expect(picker).toContainText('2 из 3');
 await expect(picker).toContainText('Другие pro-карты 7');
 await expect(picker).toContainText('Список лиги · Valve');
 await expect(picker).toContainText('Архив pro-карт · OpenDota');
 await expect(picker).toContainText('разные ID команд');
 await expect(picker.getByRole('link',{name:/последняя карта.*2025/})).toHaveAttribute('href','https://stratz.com/matches/90001');
 await expect(picker).toContainText('ID команды 52 · карт 3');
 await expect(beta).toContainText('Под другим названием 1');
 await expect(picker).toContainText('Выбрано: Synthetic Player 07 · ID 1007');
 await picker.getByRole('searchbox').fill('1001');
 await picker.getByRole('searchbox').press('Enter');
 await expect(picker.getByRole('listitem')).toContainText('0 из 3');
 await expect(picker.getByRole('listitem')).not.toContainText('Архив pro-карт');
 await expect(picker.getByRole('link',{name:/последняя карта.*2025/})).toHaveCount(1);
 await expect(picker).toContainText('Выбрано: Synthetic Player 07 · ID 1007');
 expect(attempts).toBe(3);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('account evidence opens the exact side, preserves the editor on cancel and rejects a replaced participant',async({page})=>{
 const checkedAt='2026-01-03T00:00:00.000Z';
 const side=(side:'dire'|'radiant',externalTeamId:string,name:string,start:number)=>({side,externalTeamId,name,
  players:Array.from({length:5},(_,i)=>({accountId:String(start+i),name:null,persona:null,heroId:null}))});
 const map=(mapId:string,startedAt:string,start:number)=>({mapId,startedAt,status:'ready' as const,
  source:{provider:'opendota' as const,fetchedAt:checkedAt,payloadSha256:'c'.repeat(64)},
  sides:[side('radiant','75','Синтетическая Beta',500),side('dire','76','Beta228 Team',start)] as
   [ReturnType<typeof side>,ReturnType<typeof side>]});
 const list={tournamentId:'71001',leagueId:'888',leagueName:'Mock League',checkedAt,
  maps:[map('930009','2026-01-02T00:00:00.000Z',800),map('930008','2026-01-01T00:00:00.000Z',1007)]};
 let changed=false,reads=0;
 await page.route('**/catalogue/account-evidence',async route=>{
  const body=route.request().postDataJSON();
  expect(body.includeSides).toBe(true);
  await route.fulfill({json:accountEvidence(body.accounts,'Синтетическая Beta',list,[],'not_configured',checkedAt)});
 });
 await page.route('**/catalogue/tournament-maps',async route=>{
  reads++;
  const copy=structuredClone(list);
  if(changed)copy.maps[1]!.sides[1].players[0]!.accountId='700';
  await route.fulfill({json:{status:'ready',list:copy}});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку',exact:true}).click();
 const picker=beta.getByRole('region',{name:'Аккаунт Synthetic Player 07'});
 const shortcut=picker.getByRole('button',{name:'Проверить пятёрку Beta228 Team · команда 76 · аккаунт 1007'});
 await expect(shortcut).toBeVisible();
 expect(reads).toBe(0);
 await picker.getByRole('searchbox').fill('Manual query');
 await shortcut.click();
 const panel=beta.getByRole('region',{name:'Подбор по карте'});
 await expect(panel.getByLabel('Команда в OpenDota')).toHaveValue('76');
 await expect(panel.getByLabel('Сыгранная карта')).toHaveValue('930008');
 await expect(panel).toContainText('Сторона Dire · Beta228 Team');
 await expect(panel.getByText('Проверяемый аккаунт')).toHaveCount(1);
 await expect(panel.locator('.highlight')).toContainText('ID 1007');
 await panel.getByRole('button',{name:'Отменить подбор'}).click();
 await expect(shortcut).toBeFocused();
 await expect(picker.getByRole('searchbox')).toHaveValue('Manual query');
 await expect(picker).toContainText('Выбрано: Synthetic Player 07 · ID 1007');
 changed=true;
 await shortcut.click();
 await expect(panel.getByRole('alert')).toContainText('Список карт изменился');
 await expect(panel.getByLabel('Команда в OpenDota')).toHaveValue('');
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toHaveCount(0);
 await panel.getByRole('button',{name:'Отменить подбор'}).click();
 expect(reads).toBe(2);
 expect(calls).toEqual(['registry']);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('map five previews one side, resolves a changed nickname and only writes on owner confirmation',async({page})=>{
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Подобрать по картам турнира'}).click();
 const panel=beta.getByRole('region',{name:'Подбор по карте'});
 await panel.getByLabel('ID завершённой карты').fill('920099');
 await panel.getByRole('button',{name:'Найти пятёрки'}).click();
 await expect(panel.getByRole('button',{name:/Radiant/})).toBeDisabled();
 await panel.getByRole('button',{name:/Dire/}).click();
 await expect(panel.getByRole('combobox')).toHaveCount(5);
 await expect(panel).toContainText('Сопоставлено игроков 4 из 5');
 await panel.getByRole('button',{name:'Отменить подбор'}).click();
 await expect(panel).toHaveCount(0);
 await expect(beta).not.toContainText('Аккаунты перенесены');
 await beta.getByRole('button',{name:'Подобрать по картам турнира'}).click();
 await panel.getByLabel('ID завершённой карты').fill('920099');
 await panel.getByRole('button',{name:'Найти пятёрки'}).click();
 await panel.getByRole('button',{name:/Dire/}).click();
 const transfer=panel.getByRole('button',{name:'Перенести в черновик'});
 await expect(transfer).toBeDisabled();
 await panel.getByLabel('Игрок заявки для ID 199').selectOption({label:'Synthetic Player 11'});
 await expect(panel).toContainText('Сопоставлено игроков 5 из 5');
 await transfer.click();
 await expect(beta).toContainText('Аккаунты перенесены из карты 920099');
 await expect(beta.getByRole('region',{name:'Аккаунт Synthetic Player 11'})).toContainText('ID 199');
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
 expect(calls).toEqual(['registry','map:920099','player:199']);
 await beta.getByRole('button',{name:'Подтвердить пять аккаунтов'}).click();
 await expect(beta).toContainText('Аккаунты пятёрки готовы');
 expect((await sql`SELECT account_id::text AS id FROM provider_player_links WHERE external_player_id=75015`.execute(database.db)).rows).toEqual([{id:'199'}]);
 expect(calls).toEqual(['registry','map:920099','player:199']);
});
test('map five from VPS groups repeated sides and lets owner review a replacement without a match lookup',async({page})=>{
 await page.route('**/catalogue/tournament-maps',async route=>{
  const tournamentId=route.request().url().split('/tournaments/')[1]!.split('/')[0];
  const checkedAt='2026-01-03T00:00:00.000Z';
  const maps=[0,1,2].map(n=>({status:'ready',mapId:String(930000+n),startedAt:'2026-01-01T00:00:00.000Z',
   source:{provider:'opendota',fetchedAt:checkedAt,payloadSha256:'a'.repeat(64)},
   sides:[{side:'radiant',externalTeamId:'75',name:'Other'},
    {side:'dire',externalTeamId:'76',name:'Синтетическая Beta',players:Array.from({length:5},(_,i)=>({
     accountId:String(n===2&&i===4?199:1007+i),name:null,persona:null,heroId:String(i+1)}))}]}));
  await route.fulfill({json:{status:'ready',list:{tournamentId,leagueId:'888',leagueName:'Synthetic #4',checkedAt,maps}}});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Подобрать по картам турнира'}).click();
 const panel=beta.getByRole('region',{name:'Подбор по карте'});
 await expect(panel).toContainText('Карт команды 3 · разных пятёрок 2');
 await expect(panel.getByLabel('Сыгранная карта')).toHaveValue('930000');
 await panel.getByRole('button',{name:/Пятёрка 2 · карт 1/}).click();
 await expect(panel.getByLabel('Сыгранная карта')).toHaveValue('930002');
 await expect(panel).toContainText('Сторона Dire');
 await expect(panel.getByLabel('Игрок заявки для ID 199')).toBeVisible();
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toBeDisabled();
 await panel.getByLabel('Сыгранная карта').selectOption('930001');
 await expect(panel.getByLabel('Игрок заявки для ID 199')).toHaveCount(0);
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toBeEnabled();
 expect(calls).toEqual(['registry']);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('map five selects five of six in the draft and keeps manual inclusions on cancel',async({page})=>{
 const checkedAt='2026-01-03T00:00:00.000Z';
 await page.route('**/catalogue/tournament-maps',route=>route.fulfill({json:{status:'ready',list:{
  tournamentId:'71001',leagueId:'888',leagueName:'Synthetic #4',checkedAt,
  maps:[{status:'ready',mapId:'930020',startedAt:'2026-01-01T00:00:00.000Z',
   source:{provider:'opendota',fetchedAt:checkedAt,payloadSha256:'a'.repeat(64)},
   sides:[{side:'radiant',externalTeamId:'75',name:'Синтетическая Alpha',
    players:Array.from({length:5},(_,i)=>({accountId:String(1002+i),name:null,persona:null,heroId:String(i+1)}))},
    {side:'dire',externalTeamId:'76',name:'Other'}]}]
 }}}));
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const alpha=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Alpha'})});
 await alpha.getByRole('button',{name:'Проверить пятёрку'}).click();
 const first=alpha.getByRole('checkbox',{name:'Synthetic Player 01',exact:true});
 const pick=alpha.getByRole('button',{name:'Подобрать по картам турнира'});
 const panel=alpha.getByRole('region',{name:'Подбор по карте'});
 const transfer=panel.getByRole('button',{name:'Перенести в черновик'});
 await first.check();await pick.click();
 await expect(panel).toContainText('Нужно включить отмеченных игроков Synthetic Player 01');
 await expect(transfer).toBeDisabled();
 await panel.getByRole('button',{name:'Отменить подбор'}).click();
 await expect(first).toBeChecked();
 await first.uncheck();await pick.click();
 await expect(panel).toContainText('Подбор из 6 игроков заявки');
 await expect(panel).toContainText('Сопоставлено игроков 5 из 5');
 await transfer.click();
 await expect(first).not.toBeChecked();
 await expect(alpha.getByRole('checkbox',{checked:true})).toHaveCount(5);
 await expect(alpha.getByRole('button',{name:'Подтвердить пять аккаунтов'})).toBeEnabled();
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
 await alpha.getByRole('button',{name:'Подтвердить пять аккаунтов'}).click();
 await expect(alpha).toContainText('Аккаунты пятёрки готовы');
 expect((await sql`SELECT external_player_id::text AS player,account_id::text AS account
  FROM provider_player_links ORDER BY external_player_id`.execute(database.db)).rows)
  .toEqual(Array.from({length:5},(_,i)=>({player:String(75002+i),account:String(1002+i)})));
 expect(calls).toEqual(['registry']);
});
test('Liquipedia lookup requires a numeric check before selecting a different profile nickname',async({page})=>{
 professionalNames=true;
 await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);
 await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(database.db);
 await post('/api/v1/upcoming/tournaments/71001/refresh',{});
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 const disputed=beta.getByRole('region',{name:'Аккаунт Emo',exact:true});
 await expect(disputed.getByRole('button',{name:/Emo · ID/})).toHaveCount(2);
 await expect(disputed.getByRole('button',{pressed:true})).toHaveCount(0);
 const picker=beta.getByRole('region',{name:'Аккаунт Dust',exact:true});
 await expect(picker.getByRole('button',{name:'Dust · ID 199222238'})).toHaveAttribute('aria-pressed','false');
 await picker.getByRole('searchbox').fill('DUST');
 await picker.getByRole('button',{name:'Найти в каталогах'}).click();
 await expect(picker.getByRole('link',{name:'Liquipedia'})).toHaveCount(1);
 const candidate=picker.getByRole('button',{name:'Dust · ID 199222238'});
 await expect(candidate).toHaveAttribute('aria-pressed','false');
 expect(calls).toEqual(['registry']);
 await candidate.click();
 await expect(picker).toContainText('Выбрано: Synthetic Alias · ID 199222238');
 expect(calls).toEqual(['registry','player:199222238']);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('stage account suggestions show the tournament scope and allow manual review without saving',async({page})=>{
 await page.route('**/catalogue/prepare',async route=>{
  const response=await route.fetch(),data=await response.json();
  if(data.players?.length===5){
   for(const p of data.players)p.status='linked';
   data.players[0].stageConfirmation={tournamentId:'71001',checkedAt:'2026-01-03T00:00:00.000Z',
    proofSha256:'a'.repeat(64),mapIds:['101','102','103'],days:2};
  }
  await route.fulfill({response,json:data});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await expect(beta).toContainText('Все пять аккаунтов подобраны');
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await expect(beta).toContainText('ID 1007 подобран для этого турнира');
 await expect(beta).toContainText('Карт 3, игровых дней 2');
 const picker=beta.getByRole('region',{name:'Аккаунт Synthetic Player 07'});
 await expect(picker).toBeHidden();
 const evidence=page.waitForResponse(r=>r.url().endsWith('/account-evidence'));
 await beta.getByRole('checkbox',{name:/подтверждённые аккаунты/}).check();
 await expect(picker).toBeVisible();
 expect((await evidence).status()).toBe(200);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('recent five search distinguishes empty coverage from a failed registry read',async({page})=>{
 await page.route('**/catalogue/prepare',async route=>{
  const response=await route.fetch(),data=await response.json();
  if(data.players?.length===5)data.recentFiveSearch={eligibleMaps:0,checkedAt:'2026-01-03T00:00:00.000Z'};
  else data.recentFivesUnavailable=true;
  await route.fulfill({response,json:data});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();
 await page.getByRole('link',{name:'Составы турниров →'}).click();
 for(const name of ['Beta','Alpha']){
  const team=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая '+name})});
  await team.getByRole('button',{name:'Проверить пятёрку'}).click();
  const empty='найдено карт с полным составом 0',failed='Не удалось проверить недавние пятёрки';
  await expect(team).toContainText(name==='Beta'?empty:failed);
  await expect(team).not.toContainText(name==='Beta'?failed:empty);
  await expect(team.getByRole('button',{name:'Подобрать по картам турнира'})).toBeEnabled();
 }
});
test('recent five across team IDs uses cached aliases without fetching profiles until transfer',async({page})=>{
 missingProfile=true;
 await page.clock.install({time:new Date()});
 let refreshes=0,preparations=0;
 await page.route('**/catalogue/steam-progress',async route=>{
  refreshes++;
  const at='2026-01-05T00:00:00.000Z';
  const {accounts,rosterSha256}=route.request().postDataJSON();
  expect(accounts).toEqual(['199','198','1007','1008']);
  expect(rosterSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(route.request().headers()['x-csrf-token']).toBeTruthy();
  await route.fulfill({json:{progress:{status:'ready',asOf:at,pause:null,accounts:accounts.map((accountId:string)=>({
   accountId,state:['198','199'].includes(accountId)?'matched':'no_match',at}))},
   aliases:['198','199'].map(accountId=>({accountId,name:'Synthetic Player 11',observedAt:at}))}});
 });
 const checkedAt='2026-01-03T00:00:00.000Z';
 const map={status:'ready',mapId:'930007',startedAt:'2026-01-01T00:00:00.000Z',
  source:{provider:'valve',scope:'league_roster_only',leagueId:'888',seriesId:'66',
   fetchedAt:checkedAt,payloadSha256:'a'.repeat(64)},
  sides:['radiant','dire'].map((side,k)=>({side,externalTeamId:String(75+k),name:k?'Синтетическая Beta':'Other',
   players:Array.from({length:5},(_,i)=>({accountId:String(k&&i===4?199:1002+5*k+i),name:null,persona:null,heroId:String(1+5*k+i)}))}))};
 await page.route('**/catalogue/prepare',async route=>{
  const response=await route.fetch(),data=await response.json();
  if(data.players?.some((p:{name:string})=>p.name==='Synthetic Player 11')){
   const other=structuredClone(map);
   preparations++;
   other.mapId='930008';
   other.sides[1]!.players[4]!.accountId='198';
   const review={count:3,side:'dire',teamIds:['76','77'],leagueIds:['888'],checkedAt};
   data.steamProgress={status:'ready',asOf:checkedAt,pause:{reason:'day',until:'2026-01-04T00:00:00.000Z'},
    accounts:[{accountId:'199',state:'matched',at:checkedAt},{accountId:'198',state:'queued',at:null},
     {accountId:'1007',state:'no_match',at:checkedAt},{accountId:'1008',state:'retry',at:'2026-01-03T04:00:00.000Z'}]};
   data.recentFivesByAccounts=true;
   data.recentFives=[
    {...review,map,labels:[{accountId:'199',name:'Synthetic New Alias',source:'profile',observedAt:checkedAt},
     {accountId:'199',name:'Synthetic Player 11',source:'steam_alias',observedAt:checkedAt}]},
    {...review,map:other,labels:[{accountId:'198',name:'Synthetic New Alias',source:'profile',observedAt:checkedAt}]}
   ];
  }
  await route.fulfill({response,json:data});
 });
 let reads=0;
 page.on('request',req=>{if(/catalogue\/(search|tournament-maps|map-organizations)$/.test(req.url()))reads++;});
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 const recent=beta.getByRole('region',{name:'Недавние пятёрки'});
 await expect(recent).toContainText('ID команды 76, 77');
 await expect(recent).toContainText('как минимум три подтверждённых участника заявки');
 await expect(recent).toContainText('Название на карте · Синтетическая Beta');
 await expect(recent.getByRole('progressbar',{name:'Проверка Steam'})).toHaveAttribute('value','2');
 await expect(recent).toContainText('Проверено 2 из 4');
 await expect(recent).toContainText('Суточный лимит');
 await recent.getByText('Статус аккаунтов').click();
 await expect(recent).toContainText('ID 198 · В очереди');
 await expect(recent).toContainText('ID 1007 · Совпадений нет');
 await expect(recent).toContainText('ID 1008 · Повтор после ошибки');
 await expect(recent).toContainText('История ников Steam');
 await expect(recent).toContainText('Ник не совпал с заявкой');
 await expect(recent.getByRole('link',{name:'ID 198',exact:true})).toHaveAttribute('href','https://www.opendota.com/players/198');
 await expect(recent.getByRole('link',{name:'STRATZ · ID 198'})).toHaveAttribute('href','https://stratz.com/players/198');
 await expect(recent).toContainText('В заявке без аккаунта остался Synthetic Player 11');
 await recent.getByRole('button',{name:/Сверить пятёрку · сопоставлено 4 из 5/}).click();
 const panel=beta.getByRole('region',{name:'Подбор по карте'});
 await expect(panel).toContainText('Профиль OpenDota · Synthetic New Alias');
 await expect(panel.getByLabel('Игрок заявки для ID 198')).toHaveValue('');
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toBeDisabled();
 await panel.getByRole('button',{name:'Выбрать ID 198 для Synthetic Player 11'}).click();
 await expect(panel.getByLabel('Игрок заявки для ID 198')).toHaveValue('75015');
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toBeEnabled();
 await expect(panel.getByRole('button',{name:/Выбрать ID 198/})).toHaveCount(0);
 await panel.getByRole('button',{name:'Отменить подбор'}).click();
 await recent.getByRole('button',{name:/Сверить пятёрку · сопоставлено 5 из 5/}).click();
 await expect(panel).toContainText('Лига Valve 888 · серия 66. Карта без привязки к этапу PandaScore.');
 await expect(panel).toContainText('История ников Steam · Synthetic Player 11');
 await expect(panel).toContainText('Профиль OpenDota · Synthetic New Alias');
 await expect(panel.getByLabel('Игрок заявки для ID 199')).toHaveValue('75015');
 expect(reads).toBe(0);
 const evidence=page.waitForResponse(r=>r.url().endsWith('/account-evidence')&&
  r.request().postDataJSON().accounts.includes('199'));
 await panel.getByRole('button',{name:'Перенести в черновик'}).click();
 await expect(beta).toContainText('Аккаунты перенесены из карты 930007');
 expect((await evidence).status()).toBe(200);
 expect(reads).toBe(1);
 const selected=beta.getByRole('checkbox',{name:'Synthetic Player 07',exact:true});
 await selected.uncheck();
 const before=preparations;
 await page.clock.fastForward(61000);
 await expect(recent).toContainText('Проверено 4 из 4');
 await expect(recent).toContainText('Synthetic Player 11 · ID 198 · История ников Steam');
 await expect(selected).not.toBeChecked();
 await expect(beta.getByRole('region',{name:'Аккаунт Synthetic Player 11'})).toContainText('Выбрано: Synthetic Player 11 · ID 199');
 await expect(recent.getByText('ID 198 · Ник совпал',{exact:false})).toBeVisible();
 await page.clock.fastForward(120000);
 expect(refreshes).toBe(1);
 expect(preparations).toBe(before);
 expect(reads).toBe(1);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('map five from Valve reads a stage-bound cache and only fills a draft',async({page})=>{
 missingProfile=true;
 const checkedAt='2026-01-03T00:00:00.000Z';
 const list={tournamentId:'71001',leagueId:'888',leagueName:'Synthetic #4',checkedAt,
  grid:{fetchedAt:checkedAt,payloadSha256:'c'.repeat(64)},
  maps:[{status:'ready',mapId:'930007',startedAt:'2026-01-01T00:00:00.000Z',
   source:{provider:'valve',scope:'roster_review_only',leagueId:'888',fixtureId:'44',seriesId:'66',
    fetchedAt:checkedAt,payloadSha256:'a'.repeat(64)},
   sides:['radiant','dire'].map((side,k)=>({side,externalTeamId:String(75+k),name:k?'Синтетическая Beta':'Other',
    players:Array.from({length:5},(_,i)=>({accountId:String(k&&i===4?199:1002+5*k+i),name:null,persona:null,heroId:String(1+5*k+i)}))}))}]};
 list.maps.push({...list.maps[0]!,mapId:'930006'});
 let searches=0;
 let release!:()=>void;
 const hold=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/catalogue/search',async route=>{
  expect(route.request().postDataJSON()).toEqual({kind:'players',query:'199'});
  searches++;await hold;await route.continue();
 });
 const body=JSON.stringify(list),digest=createHash('sha256').update(body).digest('hex');
 await sql`CREATE SCHEMA tournament_maps`.execute(database.db);
 await sql`CREATE TABLE tournament_maps.available (stage text,body text,digest text,league_id text,checked timestamptz)`.execute(database.db);
 await sql`INSERT INTO tournament_maps.available VALUES ('71002',${body},${digest},'888',${checkedAt})`.execute(database.db);
 await expect(readTournamentReviewList(database.db,'71002')).rejects.toThrow('invalid_binding');
 await sql`UPDATE tournament_maps.available SET stage='71001',digest='bad'`.execute(database.db);
 await expect(readTournamentReviewList(database.db,'71001')).rejects.toThrow('invalid_cache');
 await sql`UPDATE tournament_maps.available SET digest=${digest}`.execute(database.db);
 await page.route('**/catalogue/tournament-maps',async route=>{
  const stage=route.request().url().split('/tournaments/')[1]!.split('/')[0]!;
  await route.fulfill({json:{status:'ready',list:await readTournamentReviewList(database.db,stage)}});
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Подобрать по картам турнира'}).click();
 const panel=beta.getByRole('region',{name:'Подбор по карте'});
 await expect(panel.getByLabel('Команда в Valve')).toHaveValue('76');
 await expect(panel).toContainText('Только для сверки состава');
 await expect.poll(()=>searches).toBe(1);
 const unknown=panel.getByLabel('Игрок заявки для ID 199');
 await unknown.selectOption({label:'Synthetic Player 07'});
 release();
 await expect(panel).toContainText('Профиль · OpenDota');
 await expect(unknown.locator('option:checked')).toHaveText('Synthetic Player 07');
 await expect(panel.getByRole('button',{name:'Перенести в черновик'})).toBeDisabled();
 await panel.getByLabel('Сыгранная карта').selectOption('930006');
 await expect(unknown).toHaveValue('75015');
 await panel.getByLabel('Сыгранная карта').selectOption('930007');
 await expect(panel).toContainText('Сопоставлено игроков 5 из 5');
 await expect(panel.getByRole('link',{name:'Карта 930007'})).toHaveCount(0);
 const evidence=page.waitForResponse(r=>r.url().endsWith('/account-evidence')&&
  r.request().postDataJSON().accounts.includes('199'));
 await panel.getByRole('button',{name:'Перенести в черновик'}).click();
 await expect(beta).toContainText('Аккаунты перенесены из карты 930007');
 expect((await evidence).status()).toBe(200);
 await expect(beta.getByRole('region',{name:'Аккаунт Synthetic Player 11'})).toContainText('Всего pro-карт 0');
 expect(searches).toBe(1);
 expect(calls).toEqual(['registry','player:199']);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
test('tournament review shows the Steam nickname and asks for a choice when it also matches a local player',async({page})=>{
 usePersonas=true;
 await sql`INSERT INTO players(id,nickname) VALUES(99001,'Synthetic Player 07')`.execute(database.db);
 await new IdentityRepository(database.db).appendAccountEvidence({playerId:'99001',externalAccountId:'200001',provider:'opendota',
  status:'verified',eventAt:null,knownAt:new Date().toISOString(),fetchedAt:new Date().toISOString(),evidenceRef:'synthetic alternative',source:'synthetic'});
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 const picker=beta.getByRole('region',{name:'Аккаунт Synthetic Player 07',exact:true});
 await expect(picker).toContainText('Совпадение по нику «Synthetic Player 07»');
 await expect(picker.getByRole('button',{name:/ · ID 200001$/})).toHaveAttribute('aria-pressed','false');
 await expect(beta.getByRole('button',{name:/ · ID 1008$/})).toHaveAttribute('aria-pressed','true');
 const save=beta.getByRole('button',{name:'Подтвердить пять аккаунтов'});
 await expect(save).toBeDisabled();
 await picker.getByRole('button',{name:/ · ID 1007$/}).click();
 await expect(save).toBeEnabled();
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
 await save.click();await expect(beta).toContainText('Аккаунты пятёрки готовы');
 expect(calls).toEqual(['registry']);
});

test('overlapping entrants warn only three of seven teams and the owner can still prepare the others',async({page})=>{
 overlappingEntrants=true;
 await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'
  WHERE cache_key='tournament:71001'`.execute(database.db);
 expect((await post('/api/v1/upcoming/tournaments/71001/refresh',{})).json().snapshot.data).toHaveLength(7);
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const warning=page.getByText('В PandaScore одни игроки указаны у нескольких команд',{exact:true});
 await expect(warning).toHaveCount(3);
 const team=(name:string)=>page.getByRole('article').filter({has:page.getByRole('heading',{name,exact:true})});
 await expect(team('Синтетическая Alpha')).toContainText('Third · Synthetic Player 01');
 await expect(team('Fourth')).toContainText('Неполная заявка');
 for(const name of ['Синтетическая Beta','Other 5','Other 6','Other 7']){
  await expect(team(name)).toContainText('Требуется подтверждение');
  await expect(team(name)).not.toContainText('Автоподтверждение отключено');
 }
 const state=(await http(url)).json();
 expect(state.teams[0].entrantConflict).toBe(true);
 expect(state.teams[1].entrantConflict).toBeUndefined();
 const automatic=await post(url+'/apply',{requestId:randomUUID(),providerTeamId:'74001',teamId:'74001',
  teamProvider:'pandascore',expectedRevision:0,rosterSha256:state.rosterSha256,registrySha256:null,confirmedByOwner:true,
  players:Array.from({length:5},(_,i)=>({providerPlayerId:String(75001+i),accountId:String(1001+i)}))});
 expect(automatic.statusCode).toBe(409);
 const beta=team('Синтетическая Beta');
 await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Подтвердить пять аккаунтов'}).click();
 await expect(beta).toContainText('Аккаунты пятёрки готовы');
 expect((await http(url)).json().teams[0].binding).toBeNull();
 const third=team('Third');
 await third.getByRole('button',{name:'Проверить пятёрку'}).click();
 await third.getByRole('button',{name:'Подтвердить пять аккаунтов'}).click();
 await expect(third).toContainText('Используется выбор владельца для этой заявки.');
 await page.reload();
 await expect(third).toContainText('Используется выбор владельца для этой заявки.');
 await expect(team('Синтетическая Alpha')).toContainText('Требуется подтверждение');
 await expect(team('Other 7')).toContainText('Требуется подтверждение');
 expect((await http(url)).json().teams[0].binding).toBeNull();
});

test('owner prepares tournament accounts before opening a match and its catalogue reuses the five',async({page})=>{
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta'})});
 await expect(beta).toContainText('Требуется подтверждение');await beta.getByRole('button',{name:'Проверить пятёрку'}).click();
 await beta.getByRole('button',{name:'Подтвердить пять аккаунтов'}).click();await expect(beta).toContainText('Аккаунты пятёрки готовы');
 const matchState=(await http(url)).json();expect(matchState.teams[1].binding).toMatchObject({usable:true,revision:1});
 await page.reload();await expect(page.getByText('Аккаунты пятёрки готовы')).toBeVisible();
 expect(((await http(url)).json()).teams[1].binding.revision).toBe(1);expect(calls).toEqual(['registry']);
 await beta.locator('a[href="/upcoming?match=70001"]').click();
 await expect(page).toHaveURL(/\/upcoming\?match=70001$/);await expect(card(page,'B')).toContainText('Выбрано 5 / 5');
 await expect(page.getByRole('region',{name:'Прогноз всей встречи'})).toContainText('Победитель встречи · BO3');
 expect(((await http(url)).json()).teams[1].binding.revision).toBe(1);
});

test('upcoming shows the series gate without an option to request a map before the draft',async({page})=>{
 const forecastRequests:string[]=[];
 page.on('request',request=>{
  if(/\/70001\/forecast(?:$|-progress\/)/.test(new URL(request.url()).pathname))forecastRequests.push(request.method());
 });
 await page.route('**/upcoming/70001/series-forecast/readiness',async route=>{
  const response=await route.fetch(),data=await response.json();
  await route.fulfill({response,json:{...data,reasons:['SCHEDULE_SOURCE_STALE',...data.reasons]}});
 });
 await open(page);
 const series=page.getByRole('region',{name:'Прогноз всей встречи',exact:true});
 await expect(series.getByRole('heading',{name:'Победитель встречи · BO3',exact:true})).toBeVisible();
 await expect(series.getByRole('status')).toContainText('Прогноз серии пока недоступен.');
 await expect(series.getByText('Расписание устарело. Обновите список встреч.')).toBeVisible();
 await expect(page.getByText('Отдельный прогноз первой карты',{exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Получить прогноз первой карты',exact:true})).toHaveCount(0);
 await page.setViewportSize({width:360,height:800});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 expect(forecastRequests).toEqual([]);
 expect((await sql`SELECT 1 FROM upcoming_forecast_preparations`.execute(database.db)).rows).toHaveLength(0);
});

test('tournament queues missing history in match order and rereads the lineup after the worker finishes',async({page})=>{
 const roster=(await http('/api/v1/upcoming/tournaments/71001')).json();
 const sha=roster.snapshot.source.payloadSha256;
 await sql`INSERT INTO teams(id,opendota_team_id,name) VALUES(201,31,'Synthetic Alpha history'),(202,32,'Synthetic Beta history')`.execute(database.db);
 await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
  SELECT id,provider_team,source_team,71001,${sha},ARRAY[1,2]::bigint[] FROM app_users CROSS JOIN (VALUES(74001,31),(74002,32)) teams(provider_team,source_team)`.execute(database.db);
 await page.route('**/api/v1/upcoming/tournaments',async route=>{
  const response=await route.fetch(),tournaments=await response.json();
  const match=tournaments[0].matches[0];
  tournaments[0].matches.push({...match,providerMatchId:'70005',opponents:[match.opponents[1]],scheduledAt:new Date(Date.now()+3600000).toISOString()});
  await route.fulfill({response,json:tournaments});
 });
 const preparations:string[]=[],manual:string[]=[];
 page.on('request',r=>{
  const path=new URL(r.url()).pathname;
  if(r.method()==='POST'&&path.endsWith('/catalogue/prepare'))preparations.push(path.split('/').at(-3)!);
  if(r.method()==='POST'&&path.endsWith('/history-refresh'))manual.push(path);
 });
 await page.goto('/');await page.getByLabel('Логин').fill('synthetic-auto-roster');await page.getByLabel('Пароль').fill(password);
 await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Составы турниров →'}).click();
 const beta=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Синтетическая Beta',exact:true})});
 const history=beta.getByRole('region',{name:'Обновление pro-истории'});
 await expect(history.getByText('История в очереди',{exact:true})).toBeVisible();
 await expect.poll(()=>preparations.slice(0,2)).toEqual(['74002','74001']);
 await expect(history.getByRole('button',{name:'Загрузить последние pro-карты'})).toHaveCount(0);
 await page.reload();await expect(history.getByText('История в очереди',{exact:true})).toBeVisible();
 await expect.poll(()=>preparations.length).toBe(4);
 const runs=await sql<{team_id:string}>`SELECT team_id FROM history_refresh_runs ORDER BY created_at`.execute(database.db);
 expect(runs.rows.map(r=>r.team_id)).toEqual(['202','201']);
 expect(manual).toEqual([]);
 const boss=await createHistoryQueue(database.url);
 try{
  await registerHistoryWorker(boss,database.db,()=>syntheticHistoryProvider());
  await expect.poll(()=>preparations.filter(id=>id==='74002').length,{timeout:15000}).toBe(3);
  await history.getByText('История pro-карт',{exact:true}).click();
  await expect(history.getByText(/Обработано 2 из 2/)).toBeVisible();
  expect(manual).toEqual([]);
  expect((await sql`SELECT id FROM history_refresh_runs WHERE team_id=202`.execute(database.db)).rows).toHaveLength(1);
 }finally{await boss.offWork(HISTORY_QUEUE);await boss.stop({graceful:true,timeout:10000});}
});
test('automatic preparation displays candidates, selects five of six without technical forms, and reuses saved fives',async({page})=>{
 const preparations:unknown[]=[],writes:string[]=[];page.on('request',r=>{if(r.url().endsWith('/catalogue/prepare'))preparations.push(r.postDataJSON());if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
 await open(page);await expect(card(page,'B').getByRole('combobox',{name:'B: роль игрока 1',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toBeDisabled();
 await expect(card(page,'A')).toContainText('В заявке 6 игроков');await expect(card(page,'B')).toContainText('Steam32 1007');
 expect(preparations).toEqual([{externalSearch:false}]);expect(calls).toEqual(['registry']);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
 for(let i=1;i<=5;i++)await card(page,'A').getByLabel(`Synthetic Player ${String(i).padStart(2,'0')} — в пятёрку A`,{exact:true}).check();
 await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toBeEnabled();await expect(card(page,'A')).toContainText('Выбрано 5 / 5');
 await expect(page.getByRole('region',{name:'Команда A в локальной базе',exact:true})).not.toBeVisible();
 await page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true}).click();await expect(page.getByRole('button',{name:'Сравнить выбранные пятёрки',exact:true})).toBeEnabled();
 expect(preparations).toHaveLength(1);expect(writes.filter(p=>p.endsWith('/catalogue/apply'))).toHaveLength(2);
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(10);
 await page.reload();await page.getByRole('button',{name:'Выбрать',exact:true}).click();await expect(card(page,'B')).toContainText('Выбрано 5 / 5');expect(preparations).toHaveLength(1);
 await page.getByRole('button',{name:'Изменить игроков и роли',exact:true}).click();
 for(const slot of ['A','B']){
  const auto=page.getByLabel(`Автоподстановка ролей ${slot}`,{exact:true});
  await auto.uncheck();await expect(auto).not.toBeChecked();await auto.check();await expect(auto).toBeChecked();
 }
 await page.setViewportSize({width:360,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('verified global player links automatically fill a new organization without nickname decisions',async({page})=>{
 const ready=(await post(url+'/prepare',{externalSearch:false})).json(),state=(await http(url)).json(),team=ready.teams[1];
 const saved=await post(url+'/apply',{requestId:randomUUID(),providerTeamId:'74002',teamId:'74002',teamProvider:'pandascore',expectedRevision:0,
  rosterSha256:state.rosterSha256,registrySha256:ready.registrySha256,confirmedByOwner:true,
  players:team.players.map((p:{providerPlayerId:string;linkToken:string;candidates:{id:string}[]})=>({providerPlayerId:p.providerPlayerId,accountId:p.candidates[0]!.id,linkToken:p.linkToken}))});
 expect(saved.statusCode,saved.body).toBe(200);
 // The same provider players transfer to a new source organization; old decisions stay immutable.
 teamShift=10;await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);
 await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(database.db);
 await post('/api/v1/upcoming/refresh',{});await post('/api/v1/upcoming/tournaments/71001/refresh',{});
 let applies=0;page.on('request',r=>{if(r.url().endsWith('/catalogue/apply'))applies++;});
 await open(page);await expect(card(page,'B')).toContainText('Выбрано 5 / 5');expect(applies).toBe(1);
 await expect(card(page,'A')).toContainText('В заявке 6 игроков');
 await expect.poll(async()=>(await sql`SELECT id FROM expected_roster_catalogue_bindings`.execute(database.db)).rows.length).toBe(2);
});
test('partial verified links are labelled separately from suggestions and a manual account replacement loses the verified label',async({page})=>{
 const ready=(await post(url+'/prepare',{externalSearch:false})).json(),state=(await http(url)).json(),team=ready.teams[1];
 const saved=await post(url+'/apply',{requestId:randomUUID(),providerTeamId:'74002',teamId:'74002',teamProvider:'pandascore',expectedRevision:0,
  rosterSha256:state.rosterSha256,registrySha256:ready.registrySha256,confirmedByOwner:true,
  players:team.players.map((p:{providerPlayerId:string;linkToken:string;candidates:{id:string}[]})=>({providerPlayerId:p.providerPlayerId,accountId:p.candidates[0]!.id,linkToken:p.linkToken}))});
 expect(saved.statusCode,saved.body).toBe(200);
 // A new organization reuses four numeric links; its fifth provider identity is still unconfirmed.
 teamShift=10;partialTransfer=true;await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);
 await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(database.db);
 await post('/api/v1/upcoming/refresh',{});await post('/api/v1/upcoming/tournaments/71001/refresh',{});
 let applies=0;page.on('request',r=>{if(r.url().endsWith('/catalogue/apply'))applies++;});
 await open(page);const b=card(page,'B');
 await expect(b.getByText('Связь аккаунта подтверждена ранее',{exact:true})).toHaveCount(4);
 await expect(b.getByText('Предложенный аккаунт — проверьте и подтвердите',{exact:true})).toHaveCount(1);
 await expect(b.getByText('Аккаунт требует уточнения',{exact:true})).toHaveCount(0);
 await expect(b.getByRole('combobox',{name:'B: роль игрока 1',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toBeDisabled();
 await expect(page.getByRole('button',{name:'Сравнить выбранные пятёрки',exact:true})).toBeDisabled();expect(applies).toBe(0);
 await page.getByRole('button',{name:'Подготовить составы',exact:true}).click();const editor=page.getByRole('region',{name:'Соединение B',exact:true});
 await editor.getByLabel('Показать подтверждённые аккаунты B',{exact:true}).check();
 const picker=editor.getByRole('region',{name:'Аккаунт Synthetic Player 07 (B)',exact:true});
 await picker.getByRole('searchbox').fill('1001');await picker.getByRole('searchbox').press('Enter');await picker.getByRole('button',{name:/ · ID 1001$/}).click();
 await expect(b.getByText('Связь аккаунта подтверждена ранее',{exact:true})).toHaveCount(3);
 await expect(b.getByText('Выбран другой аккаунт — требуется подтверждение',{exact:true})).toHaveCount(1);
 expect(applies).toBe(0);expect((await sql`SELECT id FROM expected_roster_catalogue_bindings`.execute(database.db)).rows).toHaveLength(1);
 await page.setViewportSize({width:360,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await b.screenshot({path:'test-results/partial-linked-roster-mobile.png'});
});

test('ambiguous nicknames remain visible and make no automatic identity decision or roster write',async({page})=>{
 ambiguous=true;
 // Refresh only the isolated synthetic source snapshot so the ambiguity is part of the source data.
 await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);
 await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(database.db);
 await post('/api/v1/upcoming/tournaments/71001/refresh',{});
 await open(page);await expect(card(page,'B')).toContainText('Несколько аккаунтов');
 await expect(page.getByRole('button',{name:'Подтвердить пятёрки и роли',exact:true})).toBeDisabled();
 expect(calls).toEqual(['registry']);expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});

test('a unique local pro-history candidate preloads as an unconfirmed draft and all alternatives remain selectable',async({page})=>{
 const identity=new IdentityRepository(database.db),at=new Date().toISOString();
 for(const [id,account] of [['99001','200001'],['99002','200002']]){
  await sql`INSERT INTO players(id,nickname) VALUES(${id},'Synthetic disputed history')`.execute(database.db);
  await identity.appendAccountEvidence({playerId:id!,externalAccountId:account!,provider:'opendota',status:'verified',eventAt:null,knownAt:at,fetchedAt:at,evidenceRef:'synthetic history candidate',source:'synthetic'});
 }
 await sql`INSERT INTO heroes(id,localized_name,internal_name) VALUES(99001,'Synthetic history hero','synthetic_history_hero')`.execute(database.db);
 await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,source,ingest_state) VALUES(99001,clock_timestamp()-interval '1 day',60,true,true,'synthetic','accepted')`.execute(database.db);
 await sql`INSERT INTO match_players(match_id,player_slot,side,player_id,hero_id,source_account_id) VALUES(99001,0,'radiant',99002,99001,200002)`.execute(database.db);
 historyAlias=true;await sql`UPDATE upcoming_source_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);
 await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity'`.execute(database.db);await post('/api/v1/upcoming/tournaments/71001/refresh',{});
 await open(page);await expect(card(page,'A')).toContainText('Steam32 200002');
 await expect(card(page,'A')).toContainText('Предложен по наличию pro-истории');
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
 await card(page,'A').getByRole('button',{name:'Уточнить аккаунты A',exact:true}).click();
 const panel=page.getByRole('region',{name:'Соединение A',exact:true});await panel.getByLabel('Synthetic disputed history — включить в пятёрку',{exact:true}).check();
 const picker=panel.getByRole('region',{name:'Аккаунт Synthetic disputed history (A)',exact:true});
 await expect(picker.getByRole('button',{name:/ · ID 200002$/})).toHaveAttribute('aria-pressed','true');
 await expect(picker.getByText('Локальные pro-карты: 1',{exact:true})).toBeVisible();
 await picker.getByRole('button',{name:/ · ID 200001$/}).click();
 await expect(picker.getByRole('button',{name:/ · ID 200001$/})).toHaveAttribute('aria-pressed','true');
 expect((await sql`SELECT id FROM provider_player_links`.execute(database.db)).rows).toHaveLength(0);
});
