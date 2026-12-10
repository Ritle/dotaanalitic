import {pickScenario,scenarioPicker} from './helpers/scenario-picker';
import {test,expect} from '@playwright/test';
import {randomBytes,randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedStrength} from '../../../../tests/helpers/strength';
import {scenarioInput} from '../../../../tests/helpers/scenario';
import {reserveSyntheticDl31,storeSyntheticDl31} from './helpers/dl31-journal';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
import {LineupTemplateRepository} from '../../../api/src/modules/catalog/lineup-templates-repository';
import {sql,ScenarioRepository} from '../../../../packages/db/src/index';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,ownerId:string;
test.beforeAll(async()=>{
  database=await testDatabase();await seedStrength(database.db);password=randomBytes(24).toString('base64url');
  ownerId=(await new AuthService(database.db).provision('synthetic-scenario-browser',password)).id;
  api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179'}),{db:database.db,logger:false});await api.listen({host:'127.0.0.1',port:3151});
});
// Independent cases keep their shared fixture but do not consume each other's HTTP rate budget.
let startedCases=0;
test.beforeEach(async()=>{if(startedCases++===0)return;await api.close();
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179'}),{db:database.db,logger:false});
 await api.listen({host:'127.0.0.1',port:3151});
});
test.afterAll(async()=>{await api?.close();await database?.close();});
test('save/reload baseline, null side, immutable history and stale-tab conflict; mobile layout',async({page,context})=>{
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-scenario-browser');await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Сохранённые сценарии →'}).click();await expect(page.getByText('Пока нет сохранённых сценариев.')).toBeVisible();
  await page.getByRole('link',{name:'Создать сценарий →'}).click();const q=scenarioInput();
  await pickScenario(page,'Команда A: поиск по названию',q.teamAId,'Aurora');await pickScenario(page,'Команда B: поиск по названию',q.teamBId,'Aurora');await page.getByLabel('Название',{exact:true}).fill('Синтетический сценарий');
  await page.getByLabel('Срез данных UTC',{exact:true}).fill('2024-01-03T00:00');
  for(const [slot,line] of [['A',q.lineupA],['B',q.lineupB]] as const)for(const p of line)await pickScenario(page,`${slot}: игрок ${p.rolePos}`,p.playerId!);
  const duplicate=scenarioPicker(page,'A: игрок 2');await duplicate.getByRole('button',{name:'Заменить',exact:true}).click();await duplicate.getByRole('searchbox').fill('Synthetic Twin');await duplicate.getByRole('searchbox').press('Enter');await expect(duplicate.locator(`button[data-catalog-id="${q.lineupA[0]!.playerId}"]`)).toBeDisabled();await duplicate.locator(`button[data-catalog-id="${q.lineupA[1]!.playerId}"]`).click();
  await page.getByLabel('Ожидаемый состав A',{exact:true}).check();for(const p of q.lineupA)await pickScenario(page,`A: ожидаемый игрок роли ${p.rolePos}`,p.playerId!);
  const confirm=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});await confirm.check();
  await page.getByRole('button',{name:'Сохранить сценарий',exact:true}).click();await expect(page.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
  const savedId=new URL(page.url()).pathname.split('/').at(-1)!,first=await (await page.request.get('/api/v1/scenarios/'+savedId)).json();
  expect(first.input.lineupA.map((p:{playerId:string})=>p.playerId)).toEqual(q.lineupA.map(p=>p.playerId));expect(first.input.lineupB.map((p:{playerId:string})=>p.playerId)).toEqual(q.lineupB.map(p=>p.playerId));expect(first.input.expectedLineupA.map((p:{playerId:string})=>p.playerId)).toEqual(q.lineupA.map(p=>p.playerId));
  await expect(page.getByText('Записано после среза.',{exact:false})).toBeVisible();await page.reload();await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Синтетический сценарий');
  await expect(page.getByRole('combobox',{name:'Radiant',exact:true}).locator('option:checked')).toHaveText('Неизвестно');await expect(scenarioPicker(page,'A: ожидаемый игрок роли 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
  const other=await context.newPage();await other.goto(page.url());await expect(other.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
  await other.getByLabel('Название',{exact:true}).fill('Параллельная редакция');await other.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true}).check();
  await other.getByRole('button',{name:'Сохранить сценарий',exact:true}).click();await expect(other.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
  await page.getByLabel('Название',{exact:true}).fill('Мои несохранённые правки');await confirm.check();await page.getByRole('button',{name:'Сохранить сценарий',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('Сценарий уже изменён');await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Мои несохранённые правки');
  let reloadWrites=0;const reloadPath='**/api/v1/scenarios/'+savedId;
  await page.route(reloadPath,async r=>{if(r.request().method()==='PUT')reloadWrites++;await r.continue();});
  await page.getByRole('button',{name:'Загрузить сохранённую редакцию · заменить мои правки'}).click();await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Параллельная редакция');
  expect(reloadWrites).toBe(0);await page.unroute(reloadPath);
  await page.getByRole('combobox',{name:'Radiant',exact:true}).selectOption('B');await page.getByRole('combobox',{name:'Первый пик',exact:true}).selectOption('A');await page.getByLabel('A: замена игрока 5',{exact:true}).check();
  await expect(confirm).not.toBeChecked();await confirm.check();await page.getByRole('button',{name:'Сохранить сценарий',exact:true}).click();await expect(page.getByRole('heading',{name:'Сценарий · редакция 3',exact:true})).toBeVisible();
  const history=page.getByRole('region',{name:'История сценария'});await expect(history).toContainText('Редакция 1 · Синтетический сценарий');await expect(history).toContainText('Редакция 3 · Параллельная редакция');
  const revisions=await (await page.request.get('/api/v1/scenarios/'+savedId+'/history?offset=0')).json();expect(revisions.items.find((s:{revision:number})=>s.revision===1)).toEqual(first);
  await scenarioPicker(page,'A: игрок 1').screenshot({path:'test-results/scenarios-desktop.png'});await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await scenarioPicker(page,'A: игрок 1').screenshot({path:'test-results/scenarios-mobile.png'});await other.close();
});

test('history reads bounded labels lazily, reuses baseline IDs and preserves immutable input through refresh and failures',async({page})=>{
  const q=scenarioInput(),first=await new ScenarioRepository(database.db).save(ownerId,{...q,title:'Синтетическая история подписей',expectedLineupA:q.lineupA}),savedId=first.id;
  const metadata:string[]=[],editorNames:string[]=[];page.on('request',r=>{if(r.url().includes('/api/v1/catalog-labels?')){if(new URL(r.url()).searchParams.get('teams'))metadata.push(r.url());else editorNames.push(r.url());}});
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-scenario-browser');await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('heading',{name:'Справочники',exact:true}).waitFor();await page.goto('/scenarios/'+savedId);
  const history=page.getByRole('region',{name:'История сценария',exact:true});await expect(history).toContainText('Синтетическая история подписей');
  await expect(page.locator('#draftlab').getByRole('link',{name:'Synthetic Twin',exact:true})).toHaveCount(2);expect(editorNames).toHaveLength(1);
  expect(metadata).toEqual([]);
  const old=history.locator(':scope > details').filter({hasText:'Редакция 1 · Синтетическая история подписей'});
  await old.locator('summary').first().click();await expect(old.getByRole('link',{name:'Synthetic Twin',exact:true})).toHaveCount(4);
  expect(metadata).toHaveLength(1);expect(new URL(metadata[0]!).searchParams.get('players')!.split(',')).toHaveLength(10);
  await expect(old.getByText('Внутренний ID: '+q.lineupA[0]!.playerId,{exact:true}).first()).not.toBeVisible();
  await sql`UPDATE players SET nickname='' WHERE id=${q.lineupA[2]!.playerId}`.execute(database.db);
  await old.getByRole('button',{name:'Обновить подписи каталога',exact:true}).click();await expect(old.getByRole('link',{name:'Игрок без ника',exact:true})).toHaveCount(2);
  await old.locator('summary').first().click();await expect(old.locator('.scenario-display-labels')).toHaveCount(0);await old.locator('summary').first().click();
  await expect(old.getByRole('link',{name:'Игрок без ника',exact:true})).toHaveCount(2);expect(metadata).toHaveLength(2);
  await page.route('**/api/v1/catalog-labels?**',route=>route.fulfill({status:503,json:{error:{code:'SYNTHETIC_LABEL_FAILURE'}}}));
  await old.getByRole('button',{name:'Обновить подписи каталога',exact:true}).click();await expect(old.getByRole('status')).toContainText('Не удалось обновить подписи');
  await expect(old.getByText(/Подписи прочитаны:/)).toBeVisible();await expect(old.getByRole('link',{name:'Игрок без ника',exact:true})).toHaveCount(2);
  await page.unroute('**/api/v1/catalog-labels?**');await old.getByRole('button',{name:'Обновить подписи каталога',exact:true}).click();await expect(old.getByRole('status')).toHaveCount(0);
  expect((await (await page.request.get('/api/v1/scenarios/'+savedId+'/history?offset=0')).json()).items.find((s:{revision:number})=>s.revision===1)).toEqual(first);
  await old.screenshot({path:'test-results/scenario-history-desktop.png'});
  await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await old.screenshot({path:'test-results/scenario-history-mobile.png'});
});

test('prepare an unscheduled map from two owner-confirmed fives and save a manual edit',async({page})=>{
  const q=scenarioInput(),templates=new LineupTemplateRepository(database.db);
  for(const [team,rows] of [[q.teamAId,q.lineupA],[q.teamBId,q.lineupB]] as const){
    await templates.save(ownerId,team,{expectedRevision:0,requestId:randomUUID(),
      confirmedByOwner:true,lineup:rows.map(p=>({playerId:p.playerId!,rolePos:p.rolePos}))});
  }
  await page.goto('/login');
  await page.getByLabel('Логин').fill('synthetic-scenario-browser');
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.goto('/scenarios/new');
  await expect(page.getByLabel('Название',{exact:true})).toHaveCount(0);
  await expect(scenarioPicker(page,'A: игрок 1')).toHaveCount(0);
  await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveCount(0);
  await pickScenario(page,'Команда A: поиск по названию',q.teamAId,'Aurora');
  await expect(scenarioPicker(page,'A: игрок 1').getByRole('status')).toHaveAttribute('data-selected-id',q.lineupA[0]!.playerId!);
  await expect(scenarioPicker(page,'B: игрок 1')).toHaveCount(0);
  await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveCount(0);
  await pickScenario(page,'Команда B: поиск по названию',q.teamBId,'Aurora');
  await page.getByLabel('Название',{exact:true}).fill('Синтетический драфт без расписания');
  await expect(page.getByText('Пятёрка подставлена автоматически.',{exact:false})).toHaveCount(2);
  await expect(page.getByLabel('A: герой роли 1',{exact:true})).toBeVisible();
  const cutoff=page.getByLabel('Срез данных UTC',{exact:true});
  const current=await cutoff.inputValue();
  await cutoff.fill('2024-01-03T00:00');
  await expect(page.getByText('Можно выбрать игроков вручную.',{exact:false})).toHaveCount(2);
  await expect(page.getByLabel('A: герой роли 1',{exact:true})).toHaveCount(0);
  await cutoff.fill(current);
  await expect(page.getByText('Пятёрка подставлена автоматически.',{exact:false})).toHaveCount(2);
  const confirm=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});
  await expect(confirm).not.toBeChecked();
  await page.getByLabel('A: роль игрока 1',{exact:true}).selectOption('2');
  await cutoff.fill('2024-01-03T00:00');
  await expect(page.getByLabel('A: роль игрока 1',{exact:true})).toHaveValue('2');
  await cutoff.fill(current);
  await expect(page.getByLabel('A: роль игрока 2',{exact:true})).toHaveValue('1');
  await page.getByLabel('A: замена игрока 1',{exact:true}).check();
  await confirm.check();
  const saves:Array<{requestId:string;scenarioId:string;body:unknown}>=[];
  await page.route('**/api/v1/scenarios',async route=>{
    if(route.request().method()!=='POST')return route.continue();
    const body=route.request().postDataJSON();
    const response=await route.fetch({maxRetries:0});
    expect(response.status()).toBe(201);
    saves.push({requestId:body.requestId,scenarioId:(await response.json()).id,body});
    if(saves.length<=2)return route.abort('failed');
    return route.fulfill({response});
  });
  const saveButton=page.getByRole('button',{name:'Сохранить сценарий',exact:true});
  await saveButton.click();
  await expect(page.getByRole('alert').filter({hasText:'Не удалось подтвердить создание карты'})).toBeVisible();
  expect(saves).toHaveLength(2);
  await saveButton.click();
  await expect(page.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
  const id=new URL(page.url()).pathname.split('/').at(-1);
  expect(saves).toHaveLength(3);
  expect(saves).toEqual(Array(3).fill({requestId:id,scenarioId:id,body:saves[0]!.body}));
  const saved=await (await page.request.get('/api/v1/scenarios/'+id)).json();
  expect(saved.input.scheduledAt).toBeNull();
  expect(saved.input.lineupB.map((p:{playerId:string;rolePos:number})=>[p.playerId,p.rolePos])).toEqual(q.lineupB.map(p=>[p.playerId,p.rolePos]));
  expect(saved.input.lineupA.map((p:{playerId:string;rolePos:number})=>[p.playerId,p.rolePos])).toEqual(
    q.lineupA.map((p,i)=>[q.lineupA[i<2?1-i:i]!.playerId,p.rolePos]));
  expect(saved.input.lineupA[1].isStandin).toBe(true);
});

test.describe('saved Draft Lab on a narrow touchscreen',()=>{
  test.use({viewport:{width:360,height:800},isMobile:true,hasTouch:true});

  test('saved Draft Lab shows the H2 journal without changing hero edits or enabling forecasts',async({page})=>{
    const heroId=831;
    await sql`INSERT INTO heroes(id,internal_name,localized_name)
      VALUES (${heroId},'synthetic_journal_hero','Synthetic Journal Hero')`.execute(database.db);
    const repo=new ScenarioRepository(database.db);
    const saved=await repo.save(ownerId,{...scenarioInput(),title:'Синтетический сценарий журнала H2'});
    const history=await repo.history(ownerId,saved.id,0);
    const runId=await reserveSyntheticDl31(database.db,ownerId);
    await storeSyntheticDl31(database.db,runId,JSON.stringify({
      format:'conditional-future-evaluation-report-v1',status:'insufficient',syntheticOnly:true,
      deployable:false,activationAllowed:false,counts:{pairedMaps:2,verifiedProDenominator:3},
      coverage:2/3,dataReasons:['COVERAGE_BELOW_0_80'],
    }));
    const path='/api/v1/draft-lab/h2-assessment';
    expect((await page.request.get(path)).status()).toBe(401);
    const requests:string[]=[],writes:string[]=[];
    await page.goto('/login');
    await page.getByLabel('Логин').fill('synthetic-scenario-browser');
    await page.getByLabel('Пароль').fill(password);
    await page.getByRole('button',{name:'Войти',exact:true}).tap();
    await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
    page.on('request',request=>{
      const {pathname}=new URL(request.url());
      if(pathname===path || pathname.startsWith(path+'/'))requests.push(pathname);
      if(pathname.startsWith('/api/v1/scenarios/') && !['GET','HEAD','OPTIONS'].includes(request.method()))writes.push(pathname);
    });
    await page.goto('/scenarios/'+saved.id);
    await expect(page.locator('.dl31-journal')).toHaveCount(0);
    await page.getByRole('link',{name:'Открыть Draft Lab →',exact:true}).tap();
    const select=page.getByLabel('A: герой роли 1',{exact:true});
    await select.selectOption(String(heroId));
    const journal=page.locator('details.dl31-journal');
    await expect(journal.locator('summary')).toBeVisible();
    expect(requests).toEqual([]);
    await journal.locator('summary').tap();
    await expect(journal.getByText('Недостаточно данных для оценки.',{exact:true})).toBeVisible();
    await expect(journal.getByText(/2 из 3 карт.*66,7.*80 %/)).toBeVisible();
    await expect(journal.getByRole('link',{name:'Скачать отчёт JSON'})).toHaveAttribute('href',path+'/'+runId+'/report');
    expect(requests).toEqual([path]);
    await journal.getByRole('button',{name:'Обновить статус'}).tap();
    await expect.poll(()=>requests.length).toBe(2);
    await expect(journal.getByText('Недостаточно данных для оценки.',{exact:true})).toBeVisible();
    await expect(select).toHaveValue(String(heroId));
    await expect(page.getByRole('region',{name:'Статус прогноза после драфта'}))
      .toContainText('Модель ещё не прошла независимую проверку.');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(writes).toEqual([]);
    expect(await repo.history(ownerId,saved.id,0)).toEqual(history);
  });

  test('keeps all picks and forecast controls visible after reload without another save',async({page})=>{
    const q=scenarioInput();
    const assignments=(['A','B'] as const).flatMap((teamSlot,side)=>
      Array.from({length:5},(_,i)=>({teamSlot,rolePos:i+1,heroId:820+side*5+i})));
    await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES ${sql.join(assignments.map(({heroId})=>
      sql`(${heroId},${'synthetic_mobile_'+heroId},${'Synthetic Mobile Hero '+heroId})`))}`.execute(database.db);
    const repo=new ScenarioRepository(database.db);
    const scheduledAt=new Date(Date.parse(q.cutoffAt)+3600000).toISOString();
    const saved=await repo.save(ownerId,{...q,scheduledAt,title:'Синтетический мобильный драфт',draft:{assignments,bans:[]}});
    const history=await repo.history(ownerId,saved.id,0);
    const unexpectedWrites:string[]=[],pageErrors:string[]=[];
    page.on('pageerror',error=>pageErrors.push(error.message));
    await page.goto('/login');
    await page.getByLabel('Логин').fill('synthetic-scenario-browser');
    await page.getByLabel('Пароль').fill(password);
    await page.getByRole('button',{name:'Войти',exact:true}).tap();
    await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
    await page.route('**/api/**',route=>{
      const request=route.request();
      if(['GET','HEAD','OPTIONS'].includes(request.method()))return route.continue();
      unexpectedWrites.push(request.method()+' '+new URL(request.url()).pathname);
      return route.abort('blockedbyclient');
    });
    await page.goto('/scenarios/'+saved.id);
    await page.getByRole('link',{name:'Открыть Draft Lab →',exact:true}).tap();

    const actions=page.getByRole('complementary',{name:'Действия карты'});
    const forecast=actions.getByRole('region',{name:'Статус прогноза после драфта'});
    async function checkLayout(){
      await expect(forecast).toContainText('Модель ещё не прошла независимую проверку.');
      await expect(actions).toContainText('Редакция 1 сохранена.');
      await expect(page.getByText('Есть несохранённые изменения.',{exact:true})).toHaveCount(0);
      for(const {teamSlot,rolePos,heroId} of assignments){
        const select=page.getByLabel(`${teamSlot}: герой роли ${rolePos}`,{exact:true});
        await expect(select).toHaveValue(String(heroId));
        const bounds=await select.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(360);
        expect(bounds!.height).toBeGreaterThanOrEqual(44);
      }
      const teams=page.locator('.draft-grid > fieldset');
      await expect(teams).toHaveCount(2);
      const [a,b]=await Promise.all([teams.nth(0).boundingBox(),teams.nth(1).boundingBox()]);
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(b!.x).toBeCloseTo(a!.x,0);
      expect(b!.y).toBeGreaterThanOrEqual(a!.y+a!.height);
      expect(await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth,document.body.scrollWidth])).toEqual([360,360,360]);
      for(const control of [
        forecast,
        actions.getByRole('button',{name:'Проверить доступность героев',exact:true}),
        actions.getByRole('button',{name:'Сохранить карту',exact:true}),
      ]){
        await control.scrollIntoViewIfNeeded();
        await expect(control).toBeInViewport({ratio:0.99});
      }
    }
    await checkLayout();
    await page.reload();
    await checkLayout();
    expect(await repo.history(ownerId,saved.id,0)).toEqual(history);
    expect(unexpectedWrites).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
