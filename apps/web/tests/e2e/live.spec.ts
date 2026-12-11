import {test,expect} from '@playwright/test';
import {createHash,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {reserveSyntheticDl31,storeSyntheticDl31} from './helpers/dl31-journal';
import type {FastifyInstance} from 'fastify';
import {testDatabase} from '../../../../tests/helpers/postgres';
import {scenarioInput} from '../../../../tests/helpers/scenario';
import {seedStrength} from '../../../../tests/helpers/strength';
import {syntheticSchedule,scheduleToken} from '../../../../tests/helpers/upcoming';
import {ScenarioRepository,sql} from '../../../../packages/db/src/index';
import {buildApp} from '../../../api/src/app';
import {readConfig} from '../../../api/src/config';
import {AuthService} from '../../../api/src/modules/auth/service';
let database:Awaited<ReturnType<typeof testDatabase>>,api:FastifyInstance,calls:number,mode:'normal'|'failed'|'empty';
test.beforeEach(async({page})=>{
 test.setTimeout(60000);database=await testDatabase();calls=0;mode='normal';const password=randomBytes(20).toString('hex');await new AuthService(database.db).provision('synthetic-live-ui',password);
 api=await buildApp(readConfig({DATABASE_URL:database.url,WEB_ORIGIN:'http://127.0.0.1:5179',PANDASCORE_API_TOKEN:scheduleToken}),{db:database.db,logger:false,pandascoreFetch:async url=>{
  expect(url.pathname).toBe('/dota2/matches/running');calls++;if(mode==='failed')return new Response('{}',{status:403});
  const m=syntheticSchedule()[0]!;
  return new Response(JSON.stringify(mode==='empty'?[]:[{...m,status:'running',results:[{team_id:74002,score:0},{team_id:74001,score:1}]},
   {...m,id:70002,tournament:{id:71002,name:'Другая группа'},opponents:m.opponents.slice(0,1),status:'running',results:[]},
   {...m,id:70003,status:'finished'}]));
 }});
 await api.listen({host:'127.0.0.1',port:3151});await page.clock.install({time:new Date()});await page.goto('/live');await page.getByLabel('Логин').fill('synthetic-live-ui');await page.getByLabel('Пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();await page.getByRole('link',{name:'Live — матчи сейчас →'}).click();
 await expect(page.locator('.live-card')).toHaveCount(2);
});
test.afterEach(async()=>{await api?.close();await database?.close();});
const expire=async()=>{await sql`UPDATE live_schedule_cache SET expires_at=clock_timestamp()-interval '1 second',retry_at='-infinity'`.execute(database.db);await sql`UPDATE pandascore_request_quota SET next_request_at='-infinity',blocked_until='-infinity'`.execute(database.db);};
test('live cards show series score, unknown participant and all groups, with no forecast action and no mobile overflow',async({page})=>{
 await expect(page.getByRole('heading',{name:'Матчи сейчас',exact:true})).toBeVisible();await expect(page.getByText('1 : 0',{exact:true})).toBeVisible();await expect(page.getByText('Нет данных',{exact:true})).toBeVisible();
 const labs=page.getByRole('link',{name:'Открыть Draft Lab'});
 await expect(labs).toHaveCount(2);
 await expect(labs.first()).toHaveAttribute('href','/live/70001/draft');
 await expect(labs.last()).toHaveAttribute('href','/live/70002/draft');
 expect(await page.getByLabel('Турнир',{exact:true}).locator('option').count()).toBe(2);await expect(page.getByRole('button',{name:/Получить прогноз/})).toHaveCount(0);
 expect(calls).toBe(1);await page.getByRole('button',{name:'Обновить Live',exact:true}).click();await expect(page.getByRole('button',{name:'Обновить Live',exact:true})).toBeEnabled();expect(calls).toBe(1);
 await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'.tools/live-20261113/mobile.png',fullPage:true});
 await page.getByRole('checkbox',{name:'Автообновление раз в минуту'}).uncheck();await page.clock.fastForward(75000);await expect(page.getByText('Данные устарели: показан последний известный статус, матчи могли завершиться.')).toBeVisible();expect(calls).toBe(1);
});
test('partial Live matchup opens manual roles without assigning the sole team to a side',async({page})=>{
 await page.locator('.live-card').last().getByRole('link',{name:'Открыть Draft Lab'}).click();
 await expect(page.getByText(/Участники ещё не определены/)).toBeVisible();
 const lab=page.getByRole('region',{name:'Драфт Live-карты'});
 await expect(lab.getByRole('group',{name:'Герои A',exact:true})).toBeVisible();
 await expect(lab.getByRole('group',{name:'Герои B',exact:true})).toBeVisible();
 await expect(lab.getByRole('button',{name:'Сохранить карту'})).toBeDisabled();
});
test('Draft Lab reads the H2 journal after its owner opens the section', async ({page}) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/v1/draft-lab/h2-assessment') requests.push(request.method());
  });
  await page.locator('.live-card').last().getByRole('link', {name:'Открыть Draft Lab'}).click();
  const summary = page.getByText('Проверка модели H2 · DreamLeague 31', {exact:true});
  await expect(summary).toBeVisible();
  expect(requests).toEqual([]);
  await summary.click();
  await expect(page.getByText('Турнир ещё не зарегистрирован для независимой проверки.')).toBeVisible();
  expect(requests).toEqual(['GET']);
  await expect(page.getByRole('link', {name:'Скачать отчёт JSON'})).toHaveCount(0);
});

for (const [kind,title] of [
  ['measured','Draft Lab shows and downloads the unchanged saved H2 report'],
  ['series','Draft Lab shows a shortage of series even at full H2 coverage'],
  ['outcomes','Draft Lab explains a shortage of wins even at full H2 coverage'],
  ['negative','Draft Lab explains H2 quality failures with sufficient data'],
  ['negativeLegacy','Draft Lab shows an older negative H2 report without quality details'],
  ['legacy','Draft Lab shows and downloads a legacy H2 report without coverage'],
  ['blocked','Draft Lab explains why coverage was not calculated in the H2 report'],
] as const) test(title, async ({page}) => {
  const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const {rows: [owner]} = await sql<{id: string}>`
    SELECT id FROM app_users WHERE login='synthetic-live-ui'
  `.execute(database.db);
  const runId = await reserveSyntheticDl31(database.db,owner!.id);

  await page.setViewportSize({width:360,height:800});
  await page.locator('.live-card').last().getByRole('link',{name:'Открыть Draft Lab'}).click();
  const journal = page.locator('details.dl31-journal');
  await journal.locator('summary').click();
  await expect(journal.getByText('Расчёт зарезервирован.',{exact:true})).toBeVisible();
  const downloadLink = journal.getByRole('link',{name:'Скачать отчёт JSON'});
  await expect(downloadLink).toHaveCount(0);

  const reportFile=kind==='measured' ? process.env.DL31_TEST_JOURNAL_REPORT : undefined;
  const reportSha=kind==='measured' ? process.env.DL31_TEST_JOURNAL_SHA : undefined;
  const negative=kind==='negative' || kind==='negativeLegacy';
  expect(Boolean(reportFile)).toBe(Boolean(reportSha));
  const report=reportFile ? await readFile(reportFile,'utf8') : JSON.stringify({
    format:'conditional-future-evaluation-report-v1',status:negative ? 'negative' : 'insufficient',syntheticOnly:true,
    deployable:false,activationAllowed:false,note:'Тестовый отчёт',
    ...(kind==='measured' ? {
      counts:{pairedMaps:2,pairedSeries:1,verifiedProDenominator:3},coverage:2/3,
      dataReasons:['COVERAGE_BELOW_0_80','MAPS_BELOW_50','SERIES_BELOW_25','LABELS_BELOW_10_EACH'],
    } : kind==='series' || kind==='outcomes' ? {
      counts:{pairedMaps:60,pairedSeries:kind==='series' ? 20 : 30,verifiedProDenominator:60},coverage:1,
      dataReasons:kind==='series' ? ['SERIES_BELOW_25'] : ['LABELS_BELOW_10_EACH'],
    } : negative ? {
      counts:{pairedMaps:60,pairedSeries:30,verifiedProDenominator:60},coverage:1,
      ...(kind==='negative' ? {dataReasons:[],metricReasons:['NO_SIGNIFICANT_LOGLOSS_GAIN_OVER_H1',
        'LOGLOSS_NOT_BETTER_THAN_H0','BRIER_WORSE_THAN_H0','BRIER_WORSE_THAN_H1','H2_ECE_ABOVE_0_10','UNKNOWN_METRIC_CODE']} : {}),
    } : {
      counts:{verifiedProDenominator:2,knownPossibleMaps:4},coverage:null,
      ...(kind==='blocked' ? {reasons:['INVENTORY_INCOMPLETE_OR_BUDGET_EXCEEDED'],scoringPerformed:false} : {}),
    }),
  },null,2)+'\n';
  if(reportFile){
    expect(sha256(report)).toBe(reportSha);
    expect(JSON.parse(report)).toMatchObject({format:'conditional-future-evaluation-report-v1',
      syntheticOnly:true,deployable:false,activationAllowed:false});
  }
  await storeSyntheticDl31(database.db,runId,report);
  await journal.getByRole('button',{name:'Обновить статус'}).click();
  await expect(journal.getByText(negative ? 'Кандидат не прошёл критерии оценки.' : 'Недостаточно данных для оценки.',{exact:true})).toBeVisible();
  await expect(journal.getByText(/Тестовый отчёт/)).toBeVisible();
  const digest = sha256(report);
  const parsedReport = JSON.parse(report);
  if (kind==='measured') {
    await expect(journal.getByText('Для оценки нужно не менее 80 % парного покрытия.', {exact:false})).toBeVisible();
    const format = new Intl.NumberFormat('ru-RU', {style:'percent',maximumFractionDigits:1});
    const {pairedMaps,verifiedProDenominator} = parsedReport.counts;
    await expect(journal.getByText(`Парное покрытие — ${pairedMaps} из ${verifiedProDenominator} карт (${format.format(parsedReport.coverage)}).`, {exact:false})).toBeVisible();
    await expect(journal.getByText(/Карты — 2 из 50, не хватает 48.*Серии — 1 из 25, не хватает 24/)).toBeVisible();
  } else if (kind==='series') {
    await expect(journal.getByText(/Парное покрытие — 60 из 60 карт \(100/)).toBeVisible();
    await expect(journal.getByText('Серии — 20 из 25, не хватает 5.', {exact:true})).toBeVisible();
    await expect(journal.getByText(/Карты —|Для оценки нужно не менее 80/)).toHaveCount(0);
  } else if (kind==='outcomes' || negative) {
    await expect(journal.getByText(/Парное покрытие — 60 из 60 карт \(100/)).toBeVisible();
    await expect(journal.getByText(/Карты —|Серии —|Для оценки нужно не менее 80/)).toHaveCount(0);
  } else {
    await expect(journal.getByText(/Парное покрытие —|80 %|не хватает/)).toHaveCount(0);
  }
  const blocked = journal.getByText(/Парное покрытие не рассчитано.*неполный реестр карт или превышение лимита/);
  const outcomeFloor = journal.getByText(/В парной выборке меньше 10 побед хотя бы одной стороны/);
  if (kind==='measured' || kind==='outcomes') await expect(outcomeFloor).toBeVisible();
  else await expect(outcomeFloor).toHaveCount(0);
  if (kind==='blocked') await expect(blocked).toBeVisible();
  else await expect(blocked).toHaveCount(0);
  const quality = journal.getByRole('list',{name:'Причины отказа по качеству'});
  if (kind==='negative') {
    await expect(quality.getByRole('listitem')).toHaveCount(4);
    await expect(quality).toContainText('Не подтверждено улучшение по log loss относительно предматчевой модели H1.');
    await expect(quality).toContainText('Ошибка по log loss не ниже, чем у базовой модели H0.');
    await expect(quality.getByText(/по Brier/)).toHaveCount(1);
    await expect(quality).toContainText('выше допустимого по ECE');
    await expect(journal.getByText('UNKNOWN_METRIC_CODE')).toHaveCount(0);
  } else await expect(quality).toHaveCount(0);
  await expect(journal.getByText('SHA-256 '+digest,{exact:true})).toBeVisible();
  await expect(downloadLink).toHaveAttribute('href','/api/v1/draft-lab/h2-assessment/'+runId+'/report');
  const [download] = await Promise.all([page.waitForEvent('download'),downloadLink.click()]);
  expect(download.suggestedFilename()).toBe('draft-lab-h2-dl31.json');
  const downloaded = await readFile(await download.path());
  expect(downloaded.equals(Buffer.from(report,'utf8'))).toBe(true);
  expect(sha256(downloaded)).toBe(digest);
  expect(await journal.evaluate(element => element.scrollWidth<=element.clientWidth)).toBe(true);
});

test('positive synthetic H2 report is visible in a saved draft without enabling forecasts',async({page})=>{
  const {rows:[owner]}=await sql<{id:string}>`
    SELECT id FROM app_users WHERE login='synthetic-live-ui'
  `.execute(database.db);
  await seedStrength(database.db);
  const assignments=(['A','B'] as const).flatMap((teamSlot,side)=>
    Array.from({length:5},(_,i)=>({teamSlot,rolePos:i+1,heroId:840+side*5+i})));
  await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES ${sql.join(assignments.map(({heroId})=>
    sql`(${heroId},${'synthetic_positive_'+heroId},${'Synthetic Positive Hero '+heroId})`))}`.execute(database.db);
  const repo=new ScenarioRepository(database.db);
  const saved=await repo.save(owner!.id,{...scenarioInput(),title:'Синтетический контроль H2',draft:{assignments,bans:[]}});
  const history=await repo.history(owner!.id,saved.id,0);
  const runId=await reserveSyntheticDl31(database.db,owner!.id);
  const report=JSON.stringify({
    format:'conditional-future-evaluation-report-v1',status:'positive_synthetic_only',syntheticOnly:true,
    basis:'conditional_reconstructed',scoringPerformed:true,independentTestCompleted:false,releaseGatePassed:false,
    deployable:false,activationAllowed:false,counts:{pairedMaps:60,pairedSeries:30,verifiedProDenominator:60},
    coverage:1,dataReasons:[],metricReasons:[],
  },null,2)+'\n';
  await storeSyntheticDl31(database.db,runId,report);

  await page.setViewportSize({width:360,height:800});
  await page.goto('/scenarios/'+saved.id);
  await page.getByRole('link',{name:'Открыть Draft Lab →',exact:true}).click();
  for (const {teamSlot,rolePos,heroId} of assignments) {
    await expect(page.getByLabel(`${teamSlot}: герой роли ${rolePos}`,{exact:true})).toHaveValue(String(heroId));
  }
  const journal=page.locator('details.dl31-journal');
  await journal.locator('summary').click();
  await expect(journal.getByText('Критерии выполнены на тестовых данных.',{exact:true})).toBeVisible();
  await expect(journal.getByText(/Тестовый отчёт/)).toBeVisible();
  await expect(journal.getByText(/Парное покрытие — 60 из 60 карт \(100/)).toBeVisible();
  const forecast=page.getByRole('region',{name:'Статус прогноза после драфта'});
  await expect(forecast).toContainText('Вероятность победы после драфта не публикуется.');
  await expect(forecast.getByText('%')).toHaveCount(0);
  await expect(forecast.getByRole('button')).toHaveCount(0);
  const digest=createHash('sha256').update(report).digest('hex');
  await expect(journal.getByText('SHA-256 '+digest,{exact:true})).toBeVisible();
  const [download]=await Promise.all([page.waitForEvent('download'),journal.getByRole('link',{name:'Скачать отчёт JSON'}).click()]);
  expect(await readFile(await download.path(),'utf8')).toBe(report);
  expect(await repo.history(owner!.id,saved.id,0)).toEqual(history);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('automatic refresh respects cooldown, retains stale cards on failure, then replaces completed series with empty list',async({page})=>{
 await expire();mode='failed';await page.clock.fastForward(61000);await expect.poll(()=>calls).toBe(2);await expect(page.getByText('Не удалось обновить источник. Сохранённые данные могут быть устаревшими.')).toBeVisible();await expect(page.locator('.live-card')).toHaveCount(2);
 await page.clock.fastForward(30000);expect(calls).toBe(2);await expire();mode='empty';await page.clock.fastForward(61000);await expect.poll(()=>calls).toBe(3);await expect(page.locator('.live-card')).toHaveCount(0);await expect(page.getByText('Источник не сообщил о текущих матчах.')).toBeVisible();
});
