import {test,expect} from '@playwright/test';
import {journalViewFixture} from '../../../../tests/helpers/journal-view';
import {V1JournalFeedSchema} from '../../../../packages/contracts/dist/journal/feed.js';
test('current feed shows a new probability without report creation and keeps archive explicit',async({page})=>{
 const archive=journalViewFixture(),row=archive.rows[0]!;let calculated=false,writes=0,readResearch=0;
 const totals={series:2,correct:1,incorrect:0,pending:1,skipped:0,excluded:0,evaluated:1,accuracy:1,brierScore:0.16,brierBaseline:0.25};
 const empty={series:0,correct:0,incorrect:0,pending:0,skipped:0,excluded:0,evaluated:0,accuracy:null,brierScore:null,brierBaseline:null};
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 const response=()=>V1JournalFeedSchema.parse({readAt:'2026-11-16T12:00:00.000Z',items:calculated?[{
  predictionId:row.predictionId,requestId:row.requestId,createdAt:row.createdAt,scenario:{...row.scenario,title:'Новый синтетический прогноз'},target:row.target,
  expectedLineups:row.expectedLineups,probability:.61,calculationStatus:'done',status:'pending_verification',actualWinner:null,
  sourceChangedSinceRefresh:false,checkedAt:null,reasons:[]}]:[],nextCursor:null});
 await page.route('**/health',route=>route.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',route=>{
  const req=route.request(),url=new URL(req.url());if(req.method()!=='GET')writes++;
  if(url.pathname==='/api/v1/auth/me')return route.fulfill({json:{owner:{id:archive.requestId,login:'synthetic-current'},expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
  if(url.pathname==='/api/v1/auth/access')return route.fulfill({json:{role:'owner',canManageLineups:true}});
  if(url.pathname==='/api/v1/forecast-journal/current')return route.fulfill({json:response()});
  if(url.pathname==='/api/v1/forecast-journal/research-bo3'){
   readResearch++;
   if(readResearch>1)return route.fulfill({json:{status:'unavailable',reason:'source_unavailable'}});
   return route.fulfill({json:{status:'available',summary:{candidateId:'synthetic-bo3',specSha256:'a'.repeat(64),
    latestEvidenceAt:'2026-12-04T12:15:00Z',total:totals,
    byLineup:{matched:{...totals,series:1,pending:0},account_difference:{...empty,series:1,pending:1},unconfirmed:empty},
    matches:[{meetingId:'1000',teams:'Synthetic A — Synthetic B',status:'pending',lineup:'account_difference',
     favorite:'Synthetic A',favoriteProbability:null,winner:null,reasons:['first_map_detail_pending'],orderMethod:'opendota_intervals',
     receiptProgress:{received:1,required:2},score:null,verifiedAt:null},
    {meetingId:'1001',teams:'Synthetic C — Synthetic D',status:'correct',lineup:'matched',favorite:'Synthetic D',favoriteProbability:0.6,
     winner:'Synthetic D',reasons:[],orderMethod:'map_durations',receiptProgress:null,score:{teamA:1,teamB:2},
     verifiedAt:'2026-12-04T12:15:00Z'}]}}});
  }
  if(url.pathname==='/api/v1/forecast-journal/series')return route.fulfill({json:{items:[],nextCursor:null}});
  if(url.pathname==='/api/v1/forecast-journal')return route.fulfill({json:{items:[{requestId:archive.requestId,revision:archive.revision,sha256:archive.sha256,capturedAt:archive.capturedAt,filters:archive.summary.filters,n:1,accuracy:1}],nextBeforeRevision:null}});
  if(url.pathname==='/api/v1/forecast-journal/'+archive.requestId)return route.fulfill({json:archive});
  if(url.pathname==='/api/v1/catalog-labels')return route.fulfill({json:{source:'local_catalogue',readAt:'2026-11-16T12:00:00.000Z',teams:[{id:row.scenario.teamAId,name:'Synthetic A'},{id:row.scenario.teamBId,name:'Synthetic B'}],players:[]}});
  return route.fulfill({status:404,json:{error:{code:'SYNTHETIC_UNEXPECTED_REQUEST'}}});
 });
 await page.goto('/forecast-journal');const feed=page.getByRole('region',{name:'Текущие прогнозы',exact:true});
 await expect(feed).toContainText('Расчётов пока нет');await expect(page).not.toHaveURL(/report=/);
 const research=page.getByRole('region',{name:'Исследовательские BO3 · DreamLeague',exact:true});
 await expect(research).toContainText('проверено 1');
 await expect(research).toContainText('Brier score модели 0,16');
 await expect(research).toContainText('при прогнозе 50/50 — 0,25 · серий в сравнении 1');
 const researchRow=research.getByRole('row').filter({hasText:'Synthetic A — Synthetic B'});
 await expect(researchRow).toContainText('Ожидается протокол карты 1');
 await expect(researchRow).toContainText('Интервалы OpenDota');
 await expect(researchRow).toContainText('1/2');
 await expect(researchRow).not.toContainText('Сверено');
 await expect(researchRow).not.toContainText('до старта');
 const completed=research.getByRole('row').filter({hasText:'Synthetic C — Synthetic D'});
 await expect(completed).toContainText('1:2');
 await expect(completed).toContainText('Победитель Synthetic D');
 await expect(completed).toContainText('Сверено');
 await expect(completed.getByRole('cell',{name:/Synthetic D.*до старта/})).toContainText(/60\s*% до старта/);
 const verdict=research.getByLabel('Вердикт',{exact:true});
 await verdict.selectOption('pending');
 await expect(researchRow).toBeVisible();
 await expect(completed).toHaveCount(0);
 await expect(research).toContainText('Показано 1 из 2');
 await expect(research).toContainText('проверено 1');
 await verdict.selectOption('skipped');
 await expect(research).toContainText('По выбранным фильтрам серий нет.');
 await expect(research).toContainText('Показано 0 из 2');
 await verdict.selectOption('');
 await expect(completed).toBeVisible();
 await expect(research).toContainText('Показано 2 из 2');
 const lineup=research.getByLabel('Пятёрки первой карты',{exact:true});
 await lineup.selectOption('account_difference');
 await expect(researchRow).toContainText('Есть расхождение аккаунтов');
 await expect(completed).toHaveCount(0);
 await verdict.selectOption('correct');
 await expect(research).toContainText('Показано 0 из 2');
 await lineup.selectOption('matched');
 await expect(completed).toContainText('Обе пятёрки совпали');
 await expect(research).toContainText('Показано 1 из 2');
 await lineup.selectOption('unconfirmed');
 await expect(research).toContainText('По выбранным фильтрам серий нет.');
 await lineup.selectOption('');
 await verdict.selectOption('');
 expect(readResearch).toBe(1);
 await page.setViewportSize({width:360,height:800});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await research.getByRole('button',{name:'Обновить исследование'}).click();
 await expect(research).toContainText('Общий журнал временно недоступен');
 await page.setViewportSize({width:1280,height:720});
 calculated=true;await page.reload();
 const card=feed.getByRole('row',{name:'Прогноз: Новый синтетический прогноз',exact:true});
 await expect(card).toContainText('Результат не проверен');await expect(card).toContainText('61');await expect(card).toContainText('Synthetic A');
 await expect(page.getByRole('article',{name:'Сохранённый отчёт журнала',exact:true})).toHaveCount(0);
 await page.setViewportSize({width:360,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:'.tools/s307-table-current-mobile.png',fullPage:true});
 await page.getByRole('region',{name:'История отчётов',exact:true}).getByRole('link').click();
 await expect(page.getByRole('article',{name:'Сохранённый отчёт журнала',exact:true})).toContainText('Прогноз верен');
 await expect(feed).toHaveCount(0);await page.getByRole('link',{name:'← Все текущие прогнозы',exact:true}).click();
 await expect(card).toContainText('Результат не проверен');expect(writes).toBe(0);expect(errors).toEqual([]);
});

test('research BO3 explains a first-map conflict until it is corroborated',async({page})=>{
 const empty={series:0,correct:0,incorrect:0,pending:0,skipped:0,excluded:0,evaluated:0,accuracy:null,brierScore:null,brierBaseline:null};
 const pending={...empty,series:1,pending:1};
 let corroborated=false;
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',r=>{
  const path=new URL(r.request().url()).pathname;
  if(path.endsWith('/auth/me'))return r.fulfill({json:{owner:{id:journalViewFixture().requestId,login:'synthetic'},
    expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
  if(path.endsWith('/auth/access'))return r.fulfill({json:{role:'owner',canManageLineups:true}});
  if(path.endsWith('/research-bo3')){
   const lineup=corroborated?'matched':'unconfirmed';
   return r.fulfill({json:{status:'available',summary:{candidateId:'synthetic-bo3',specSha256:'c'.repeat(64),
    latestEvidenceAt:null,total:pending,byLineup:{matched:empty,account_difference:empty,unconfirmed:empty,[lineup]:pending},
    matches:[{meetingId:'1000',teams:'Synthetic A — Synthetic B',status:'pending',lineup,
     favorite:null,favoriteProbability:null,winner:null,score:null,verifiedAt:null,orderMethod:null,receiptProgress:null,
     reasons:[corroborated?'running':'first_map_binding_conflict']}]}}});
  }
  if(path.endsWith('/current'))return r.fulfill({json:{readAt:'2026-12-04T19:00:00.000Z',items:[],nextCursor:null}});
  if(path.endsWith('/series'))return r.fulfill({json:{items:[],nextCursor:null}});
  return r.fulfill({json:{items:[],nextBeforeRevision:null}});
 });
 await page.goto('/forecast-journal');
 const research=page.getByRole('region',{name:'Исследовательские BO3 · DreamLeague',exact:true});
 const row=research.getByRole('row').filter({hasText:'Synthetic A — Synthetic B'});
 const explanation='Источники расходятся по первой карте';
 await expect(row).toContainText(explanation);
 await expect(row).toContainText('Пятёрки не сверены');
 corroborated=true;
 await research.getByRole('button',{name:'Обновить исследование'}).click();
 await expect(row).toContainText('Обе пятёрки совпали');
 await expect(row).not.toContainText(explanation);
 await expect(row).toContainText('Серия идёт');
 await expect(row).toContainText('Ожидает проверки');
 await expect(row).not.toContainText(/Победитель|Сверено|до старта/);
});

test('BO3 shows an empty state, then one row with lazily loaded versions',async({page})=>{
 const checkedAt='2026-11-27T09:00:00.000Z',matchId='9007199254742999';
 const team=(providerTeamId:string,name:string|null)=>({providerTeamId,name,catalogueBindingId:null,roleTemplateId:null});
 const snapshot={targetUnit:'series',provider:'pandascore',providerMatchId:matchId,bestOf:3,
  scheduledAt:'2026-11-28T09:00:00.000Z',checkedAt,sourceFetchedAt:checkedAt,sourceSha256:'a'.repeat(64),
  leagueId:'71',editionId:'72',tournamentId:'73',teamA:team('74','Synthetic A'),teamB:team('75',null),
  status:'unavailable',teamAWinProbability:null,teamBWinProbability:null,modelVersion:null,reasons:['SERIES_MODEL_NOT_VALIDATED']};
 const revision=(n:number)=>({id:String(100+n),revision:n,snapshot,countsInMetrics:false});
 let populated=false,refreshes=0;
 const score={receiptId:'901',sourceSha256:'d'.repeat(64),fetchedAt:checkedAt,scoreA:1,scoreB:2};
 const result=(version=refreshes)=>{
  if(version===1) return {...score,state:'provider',reason:'SERIES_MAP_MISSING',mapNumber:2};
  if(version===2) return {...score,state:'verified',seriesId:'321',bindingBasis:'direct',pairReviewId:'20',
   maps:[1,2,3].map(n=>({providerGameId:String(100+n),matchId:String(200+n),outcomeReceiptId:String(300+n)}))};
  return {...score,state:'provider',reason:'SERIES_MAP_WINNER_CONFLICT',mapNumber:2};
 };
 const historyQueries:string[]=[];
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',r=>{
  const url=new URL(r.request().url());
  const journal='/api/v1/forecast-journal';
  if(url.pathname===journal+'/series') return r.fulfill({json:{items:populated?[{...revision(2),result:refreshes?result():undefined}]:[],nextCursor:null}});
  if(url.pathname===journal+'/series/'+matchId+'/result/refresh'){
   expect(r.request().method()).toBe('POST');expect(r.request().headers()['x-csrf-token']).toBe('synthetic');
   refreshes++;return r.fulfill({json:result()});
  }
  if(url.pathname===journal+'/series/'+matchId){
   historyQueries.push(url.search);
   return r.fulfill({json:url.searchParams.has('beforeRevision')?
    {items:[revision(1)],nextBeforeRevision:null}:{items:[revision(2)],nextBeforeRevision:2}});
  }
  if(url.pathname===journal+'/series/'+matchId+'/result/history'){
   return r.fulfill({json:{items:[3,2,1].filter(n=>n<=refreshes).map(n=>({revision:n,attemptRevision:2,
    checkedAt,result:result(n)})),nextBeforeRevision:null}});
  }
  if(url.pathname===journal+'/current') return r.fulfill({json:{readAt:checkedAt,items:[],nextCursor:null}});
  if(url.pathname===journal) return r.fulfill({json:{items:[],nextBeforeRevision:null}});
  if(url.pathname==='/api/v1/auth/me') return r.fulfill({json:{owner:{id:journalViewFixture().requestId,login:'synthetic'},
   expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
  return r.fulfill({json:{role:'owner',canManageLineups:true}});
 });
 await page.goto('/forecast-journal');
 const series=page.getByRole('region',{name:'Предматчевые расчёты BO3',exact:true});
 await expect(series).toContainText('Сохранённых попыток BO3 пока нет.');
 populated=true;
 await series.getByRole('button',{name:'Обновить серии'}).click();
 const row=series.getByRole('row').filter({hasText:'Synthetic A'});
 await expect(row).toHaveCount(1);
 await expect(row).toContainText('ID 75');
 await expect(row).toContainText('Прогноз не выдан');
 await expect(row).not.toContainText('%');
 await expect(row).toContainText('Счёт ещё не получен');
 await row.getByRole('button',{name:'Проверить счёт'}).click();
 await expect(row).toContainText('1:2');
 await expect(row).toContainText('Счёт PandaScore · сверка по картам не завершена');
 await expect(row).toContainText('Карта 2. Нет данных в OpenDota.');
 await row.getByRole('button',{name:'Проверить счёт'}).click();
 await expect(row).toContainText('Счёт подтверждён по картам OpenDota (3)');
 await row.getByRole('button',{name:'Проверить счёт'}).click();
 await expect(row).toContainText('Карта 2. Источники указывают разных победителей карты.');
 await expect(row).not.toContainText('Счёт подтверждён по картам OpenDota');
 await expect(row).toContainText('1:2');
 expect(historyQueries).toEqual([]);
 await row.getByText('Версии расчёта',{exact:true}).focus();
 await page.keyboard.press('Enter');
 await expect(row.getByRole('listitem')).toContainText('Версия 2');
 await row.getByRole('button',{name:'Ранние версии'}).click();
 await expect(row.getByRole('listitem')).toContainText('Версия 1');
 expect(historyQueries).toEqual(['?asOf=102','?asOf=102&beforeRevision=2']);
 await row.getByText('История проверок счёта',{exact:true}).click();
 const decisions=row.getByRole('list',{name:'Сохранённые проверки'});
 await expect(decisions.getByRole('listitem')).toHaveCount(3);
 await expect(decisions.getByRole('listitem').first()).toContainText('Карта 2. Источники указывают разных победителей');
 await expect(decisions.getByRole('listitem').nth(1)).toContainText('Счёт подтверждён по картам OpenDota (3)');
 await expect(decisions.getByRole('listitem').last()).toContainText('Карта 2. Нет данных в OpenDota.');
 await page.setViewportSize({width:360,height:800});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
