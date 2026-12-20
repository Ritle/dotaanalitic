import {test,expect} from '@playwright/test';
import {randomBytes} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {seedDraft,draftInput,draftRule} from '../../../../tests/helpers/draft';
import {ScenarioRepository} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';import {readConfig} from '../../../api/src/config';import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,password:string,id:string,recoveryId:string,twoTabId:string;
const navigationIds:string[]=[];
const navigationAssessments:string[]=[];
test.beforeAll(async()=>{
  database=await testDatabase();await seedDraft(database.db);await draftRule(database.db,1,true);await draftRule(database.db,12,false);
  password=randomBytes(24).toString('base64url');const owner=await new AuthService(database.db).provision('synthetic-draft-browser',password);
  const q=draftInput();delete q.draft;const saved=await new ScenarioRepository(database.db).save(owner.id,q);
  id=saved.id;
  const recovery=draftInput();recovery.title='Synthetic save recovery';recovery.scheduledAt=null;
  recoveryId=(await new ScenarioRepository(database.db).save(owner.id,recovery)).id;
  const twoTab=draftInput();twoTab.title='Synthetic two-tab draft';twoTab.scheduledAt=null;
  twoTabId=(await new ScenarioRepository(database.db).save(owner.id,twoTab)).id;
  for(const title of ['Synthetic navigation A','Synthetic navigation B']){
    const input=draftInput();input.title=title;input.scheduledAt=null;
    const snapshot=await new ScenarioRepository(database.db).save(owner.id,input);
    navigationIds.push(snapshot.id);
    navigationAssessments.push(JSON.stringify(snapshot.draftAssessment));
  }
});
test.beforeEach(async()=>{
  api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179'}),{db:database.db,logger:false});
  await api.listen({host:'127.0.0.1',port:3151});
});
test.afterEach(async({page})=>{page.removeAllListeners('dialog');await page.close();await api?.close();});
test.afterAll(async()=>{await database?.close();});

test('unsaved draft survives cancelled route changes and reload without entering another scenario',async({page})=>{
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-draft-browser');
  await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  const [a,b]=navigationIds;
  await page.goto('/scenarios/'+a);
  const hero=page.getByRole('combobox',{name:'A: герой роли 1',exact:true});
  await expect(hero).toHaveValue('');
  const dialogs:string[]=[];
  let accept=false;
  page.on('dialog',async dialog=>{dialogs.push(dialog.type());if(accept)await dialog.accept();else await dialog.dismiss();});
  await hero.selectOption('1');
  await page.getByRole('combobox',{name:'Герой для бана',exact:true}).selectOption('2');
  await page.getByRole('button',{name:'Добавить бан',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill('Unsaved navigation A');
  await page.getByRole('link',{name:'Открыть Draft Lab →',exact:true}).click();
  await expect(page).toHaveURL(new RegExp('/scenarios/'+a+'/draft'));
  expect(dialogs).toEqual([]);
  await expect(hero).toHaveValue('1');
  await page.getByRole('link',{name:'Synthetic navigation B',exact:true}).click();
  await expect.poll(()=>dialogs.length).toBe(1);
  await expect(page).toHaveURL(new RegExp('/scenarios/'+a+'/draft'));
  await expect(hero).toHaveValue('1');
  await expect(page.getByRole('button',{name:'Удалить бан 2',exact:true})).toBeVisible();
  await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Unsaved navigation A');
  await page.getByRole('link',{name:'← Справочники',exact:true}).click();
  await expect.poll(()=>dialogs.length).toBe(2);
  await expect(hero).toHaveValue('1');
  await page.evaluate(()=>window.location.reload());
  await expect.poll(()=>dialogs.at(-1)).toBe('beforeunload');
  await expect(hero).toHaveValue('1');
  let release!:()=>void,entered!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  await page.route('**/api/v1/scenarios/draft-check',async route=>{
    entered();await pending;await route.continue();
  });
  try{
    await page.getByRole('button',{name:'Проверить доступность героев',exact:true}).click();
    await started;
    const beforeBusy=dialogs.length;
    await page.getByRole('link',{name:'Synthetic navigation B',exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('Дождитесь завершения текущего запроса');
    await expect(page).toHaveURL(new RegExp('/scenarios/'+a+'/draft'));
    expect(dialogs).toHaveLength(beforeBusy);
  }finally{release();}
  await expect(page.getByRole('button',{name:'Проверить доступность героев',exact:true})).toBeEnabled();
  await page.unroute('**/api/v1/scenarios/draft-check');
  accept=true;
  await page.getByRole('link',{name:'Synthetic navigation B',exact:true}).click();
  await expect(page).toHaveURL('/scenarios/'+b);
  await expect(hero).toHaveValue('');
  await expect(page.getByRole('button',{name:'Удалить бан 2',exact:true})).toHaveCount(0);
  const count=dialogs.length;
  await page.getByRole('link',{name:'Synthetic navigation A',exact:true}).click();
  await expect(page).toHaveURL('/scenarios/'+a);
  await expect(hero).toHaveValue('');
  await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Synthetic navigation A');
  expect(dialogs).toHaveLength(count);
});
test('two tabs keep local edits after background refresh and failed conflict reload',async({page,context})=>{
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-draft-browser');
  await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.goto('/scenarios/'+twoTabId);
  const other=await context.newPage();
  const title=page.getByLabel('Название',{exact:true});
  const hero=page.getByRole('combobox',{name:'A: герой роли 1',exact:true});
  const confirm=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});
  const controls=page.getByRole('complementary',{name:'Действия карты'});
  const save=controls.getByRole('button',{name:'Сохранить сценарий',exact:true});
  const reload=controls.getByRole('button',{name:'Загрузить сохранённую редакцию · заменить мои правки'});
  const path='/api/v1/scenarios/'+twoTabId;
  try{
    await other.goto('/scenarios/'+twoTabId);
    await expect(other.getByRole('heading',{name:'Сценарий · редакция 1',exact:true})).toBeVisible();
    await title.fill('Local unsaved draft');await hero.selectOption('1');
    await other.getByLabel('Название',{exact:true}).fill('Saved from another tab');
    await other.getByRole('combobox',{name:'A: герой роли 1',exact:true}).selectOption('2');
    await other.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true}).check();
    await other.getByRole('button',{name:'Сохранить сценарий',exact:true}).click();
    await expect(other.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
    await page.bringToFront();
    const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname===path&&r.request().method()==='GET');
    await page.evaluate(()=>{window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'));});
    await refreshed;
    await expect(title).toHaveValue('Local unsaved draft');await expect(hero).toHaveValue('1');
    await confirm.check();await save.click();
    await expect(controls.getByRole('alert')).toContainText('Сценарий уже изменён');
    await page.route('**'+path,route=>route.request().method()==='GET'?route.fulfill({status:503,body:'{}'}):route.continue());
    await reload.click();
    await expect(controls.getByRole('alert')).toContainText('Не удалось загрузить редакцию');
    await expect(title).toHaveValue('Local unsaved draft');await expect(hero).toHaveValue('1');
    await expect(reload).toBeVisible();
    await page.unroute('**'+path);
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**'+path,async route=>{if(route.request().method()==='GET'){await pending;}await route.continue();});
    try{
      await reload.click();
      await expect(title).toBeDisabled();await expect(hero).toBeDisabled();await expect(reload).toBeDisabled();
    }finally{release();}
    await expect(page.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
    await expect(title).toBeEnabled();await expect(title).toHaveValue('Saved from another tab');await expect(hero).toHaveValue('2');
    await expect(controls.getByRole('alert')).toHaveCount(0);
    const history=await (await page.request.get(path+'/history')).json();
    expect(history.items).toHaveLength(2);
  }finally{await other.close();}
});

test('lost update response preserves edits and recovers the committed draft without duplicate revisions',async({page})=>{
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-draft-browser');
  await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
  await page.goto('/scenarios/'+recoveryId);
  const hero=page.getByRole('combobox',{name:'A: герой роли 1',exact:true});
  const title=page.getByLabel('Название',{exact:true});
  const confirm=page.getByLabel('Подтверждаю выбранные 5+5, роли и необязательные ожидаемые составы',{exact:true});
  const save=page.getByRole('button',{name:'Сохранить сценарий',exact:true});
  const controls=page.getByRole('complementary',{name:'Действия карты'});
  const endpoint='**/api/v1/scenarios/'+recoveryId;
  const before=await (await page.request.get('/api/v1/scenarios/'+recoveryId)).json();
  await hero.selectOption('1');await title.fill('Committed despite lost response');await confirm.check();
  let puts=0;
  await page.route(endpoint,async route=>{
    if(route.request().method()!=='PUT')return route.continue();
    puts++;
    const response=await route.fetch({maxRetries:0});
    if(puts===1){expect(response.status()).toBe(200);return route.abort('failed');}
    expect(response.status()).toBe(409);return route.fulfill({response});
  });
  await save.click();
  await expect(controls.getByRole('alert')).toContainText('Не удалось подтвердить сохранение карты');
  await expect(hero).toHaveValue('1');await expect(title).toHaveValue('Committed despite lost response');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(controls.getByRole('alert')).toContainText('Сценарий уже изменён');
  await expect(hero).toHaveValue('1');
  expect(puts).toBe(2);
  const committed=await (await page.request.get('/api/v1/scenarios/'+recoveryId)).json();
  expect(committed.revision).toBe(2);
  await controls.getByRole('button',{name:'Загрузить сохранённую редакцию · заменить мои правки'}).click();
  await expect(page.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
  await expect(hero).toHaveValue('1');await expect(controls.getByRole('alert')).toHaveCount(0);
  await page.unroute(endpoint);
  await title.fill('Retry after failure before commit');await confirm.check();
  await page.route(endpoint,route=>route.request().method()==='PUT'?route.abort('failed'):route.continue());
  await save.click();
  await expect(controls.getByRole('alert')).toContainText('Не удалось подтвердить сохранение карты');
  expect((await (await page.request.get('/api/v1/scenarios/'+recoveryId)).json()).revision).toBe(2);
  await expect(title).toHaveValue('Retry after failure before commit');
  await page.unroute(endpoint);await save.click();
  await expect(page.getByRole('heading',{name:'Сценарий · редакция 3',exact:true})).toBeVisible();
  await page.reload();await expect(title).toHaveValue('Retry after failure before commit');await expect(hero).toHaveValue('1');
  const history=await (await page.request.get('/api/v1/scenarios/'+recoveryId+'/history')).json();
  expect(history.items).toHaveLength(3);
  expect(history.items.find((s:{revision:number})=>s.revision===1)).toEqual(before);
  expect(history.items.find((s:{revision:number})=>s.revision===2)).toEqual(committed);
});

for(const lateStatus of [200,503]){
  test(`late draft check ${lateStatus} cannot change the next card or unlock its request`,async({page})=>{
    await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-draft-browser');
    await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();
    await page.goto('/scenarios/'+navigationIds[0]);
    await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Synthetic navigation A');
    // Deliver the saved synthetic responses even after cancellation to exercise stale response handling.
    await page.evaluate(({status,assessments})=>{
      const original=window.fetch.bind(window);
      let sequence=0;
      window.fetch=async(input,init)=>{
        if(!String(input).endsWith('/scenarios/draft-check'))return original(input,init);
        const index=++sequence;
        init?.signal?.addEventListener('abort',()=>document.body.dataset.cancelledCheck=String(index),{once:true});
        await new Promise<void>(resolve=>{
          window.addEventListener('release-check-'+index,()=>resolve(),{once:true});
          document.body.dataset.pendingCheck=String(index);
        });
        return Response.json(JSON.parse(assessments[index-1]!),{status:index===1?status:200});
      };
    },{status:lateStatus,assessments:navigationAssessments});
    const check=page.getByRole('button',{name:'Проверить доступность героев',exact:true});
    const preview=page.getByRole('region',{name:'Проверка доступности драфта',exact:true});
    await check.click();
    await expect(page.locator('body')).toHaveAttribute('data-pending-check','1');
    await page.getByRole('link',{name:'Synthetic navigation B',exact:true}).click();
    await expect(page.getByLabel('Название',{exact:true})).toHaveValue('Synthetic navigation B');
    await expect(page.locator('body')).toHaveAttribute('data-cancelled-check','1');
    await check.click();
    await expect(page.locator('body')).toHaveAttribute('data-pending-check','2');
    await page.evaluate(async()=>{
      window.dispatchEvent(new Event('release-check-1'));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    });
    await expect(check).toBeDisabled();
    await expect(preview).toHaveCount(0);
    await expect(page.getByRole('complementary',{name:'Действия карты'}).getByRole('alert')).toHaveCount(0);
    await page.evaluate(()=>window.dispatchEvent(new Event('release-check-2')));
    await expect(check).toBeEnabled();
    await expect(preview).toBeVisible();
  });
}

test('Draft Lab partial/complete picks, bans, swap, unknown vs source deny, immutable history and mobile layout',async({page})=>{
  await page.goto('/login');await page.getByLabel('Логин').fill('synthetic-draft-browser');await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Справочники',exact:true})).toBeVisible();await page.setViewportSize({width:1440,height:900});await page.goto(`/scenarios/${id}/draft`);
  const hero=(slot:string,role:number)=>page.getByRole('combobox',{name:`${slot}: герой роли ${role}`,exact:true}),save=page.getByRole('button',{name:'Сохранить карту',exact:true});
  const forecastStatus=page.getByRole('region',{name:'Статус прогноза после драфта',exact:true});
  const gate='Модель ещё не прошла независимую проверку. Вероятность победы после драфта не публикуется.';
  await expect(forecastStatus).toContainText(gate);
  const preparation=forecastStatus.getByRole('region',{name:'Подготовка расчёта',exact:true});
  await expect(preparation).toContainText('Назначьте ещё 10 героев');
  await preparation.getByRole('button',{name:'Выбрать героев',exact:true}).click();
  await expect(hero('A',1)).toBeFocused();
  await expect(hero('A',1)).toHaveValue('');
  const board=await page.locator('#draftlab').boundingBox();expect(board!.width).toBeGreaterThan(900);expect(board!.y).toBeLessThan(400);
  for(const side of ['A','B']){const last=await hero(side,5).boundingBox();expect(last!.y+last!.height).toBeLessThan(900);}
  await expect(save).toBeInViewport();
  await expect(page.getByRole('complementary',{name:'Действия карты',exact:true})).toContainText('Выбрано героев: 0 / 10');await hero('A',1).selectOption('1');await page.getByRole('button',{name:'Проверить доступность героев',exact:true}).click();
  const preview=page.getByRole('region',{name:'Проверка доступности драфта',exact:true});await expect(preview).toContainText('Указанные герои доступны');await expect(preview).toContainText('Порядок пиков и банов не проверялся');
  await expect(hero('A',2).locator('option[value="1"]')).toHaveJSProperty('disabled',true);
  await expect(hero('B',1).locator('option[value="1"]')).toHaveJSProperty('disabled',true);
  await expect(hero('A',1).locator('option[value="1"]')).toHaveJSProperty('disabled',false);
  await expect(page.getByRole('combobox',{name:'Герой для бана',exact:true}).locator('option[value="1"]')).toHaveJSProperty('disabled',true);
  await hero('A',2).evaluate(element=>{
    (element as HTMLSelectElement).value='1';
    element.dispatchEvent(new Event('change',{bubbles:true}));
  });
  await expect(hero('A',2)).toHaveValue('');
  await expect(page.getByRole('alert')).toContainText('Этот герой уже выбран для другого игрока или находится в бане.');
  await expect(preview).toHaveCount(1);
  await hero('A',2).selectOption('2');await page.getByRole('combobox',{name:'Герой для бана',exact:true}).selectOption('3');await page.getByRole('combobox',{name:'Команда бана',exact:true}).selectOption('B');await page.getByRole('button',{name:'Добавить бан',exact:true}).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(hero('A',3).locator('option[value="3"]')).toHaveJSProperty('disabled',true);
  await expect(hero('B',3).locator('option[value="3"]')).toHaveJSProperty('disabled',true);
  await page.getByRole('button',{name:'Проверить доступность героев',exact:true}).click();await expect(preview).toContainText('Доступность не установлена полностью');
  await save.click();await expect(page.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();await page.reload();
  await expect(hero('A',1)).toHaveValue('1');await expect(hero('A',2)).toHaveValue('2');await expect(page.getByRole('button',{name:'Удалить бан 3',exact:true})).toBeVisible();
  await page.getByLabel('Поиск героев в локальном каталоге',{exact:true}).fill('no-such-synthetic-hero');await expect(page.getByText('Герои по запросу не найдены.',{exact:false})).toBeVisible();await expect(hero('A',1)).toHaveValue('1');await expect(hero('A',2)).toHaveValue('2');
  await page.getByLabel('Поиск героев в локальном каталоге',{exact:true}).fill('');
  await hero('A',1).selectOption('12');await page.getByRole('button',{name:'Проверить доступность героев',exact:true}).click();await expect(preview).toContainText('Есть подтверждённый запрет');
  await preview.getByText('Герои, патч и источники проверки',{exact:true}).click();
  await expect(preparation.locator('[data-draft-step="restriction"]')).toContainText('Замените героя');
  await preview.getByText('Источники проверки',{exact:true}).click();await expect(preview).toContainText('synthetic:draft-hero-12-false');
  await save.click();await expect(page.getByRole('alert')).toContainText('недоступен по подтверждённому источнику');await expect(hero('A',1)).toHaveValue('12');await expect(page.getByRole('heading',{name:'Сценарий · редакция 2',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Удалить бан 3',exact:true}).click();
  await expect(hero('A',3).locator('option[value="3"]')).toHaveJSProperty('disabled',false);
  await hero('A',1).selectOption('');
  await expect(hero('B',1).locator('option[value="12"]')).toHaveJSProperty('disabled',false);
  await hero('A',2).selectOption('1');await hero('A',1).selectOption('2');
  for(let i=2;i<10;i++)await hero(i<5?'A':'B',i%5+1).selectOption(String(i+1));
  await page.getByRole('combobox',{name:'Герой для бана',exact:true}).selectOption('11');await page.getByRole('button',{name:'Добавить бан',exact:true}).click();
  for(let i=0;i<10;i++)await expect(hero(i<5?'A':'B',i%5+1)).toHaveValue(String(i===0?2:i===1?1:i+1));
  await expect(page.getByRole('button',{name:'Удалить бан 11',exact:true})).toBeVisible();
  const savedResponse=page.waitForResponse(r=>r.url().endsWith('/api/v1/scenarios/'+id)&&r.request().method()==='PUT');
  await save.click();const response=await savedResponse;expect(response.status(),await response.text()).toBe(200);
  expect(response.request().postDataJSON().input.draft.assignments).toHaveLength(10);expect((await response.json()).draftAssessment.assignedHeroes).toBe(10);
  await expect(page.getByRole('heading',{name:'Сценарий · редакция 3',exact:true})).toBeVisible();
  const savedCheck=page.getByRole('region',{name:'Сохранённая проверка драфта',exact:true}).first();
  await expect(savedCheck).toContainText('Назначено 10 / 10');await expect(savedCheck).not.toContainText('Прогноз после драфта недоступен');
  await expect(preparation.locator('[data-draft-step="heroes"]')).toHaveCount(0);
  await expect(preparation.locator('[data-draft-step="save"]')).toHaveCount(0);
  await expect(forecastStatus).toContainText(gate);
  await page.getByText('История карты',{exact:true}).click();
  const history=page.getByRole('region',{name:'История сценария'});await history.locator('summary').filter({hasText:'Редакция 1 ·'}).click();await expect(history).toContainText('Драфт не входил в эту редакцию');
  await page.locator('#draftlab').screenshot({path:'test-results/draft-desktop.png'});await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.locator('#draftlab').screenshot({path:'test-results/draft-mobile.png'});await page.reload();await expect(hero('A',1)).toHaveValue('2');await expect(hero('A',2)).toHaveValue('1');
});
