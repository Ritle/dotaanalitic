import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';

const now='2026-12-21T19:00:00.000Z',sha='a'.repeat(64);
function localFive(){
 return Array.from({length:5},(_,i)=>({providerPlayerId:String(10+i),name:'Member '+i,linkToken:sha,
   status:i<3?'linked':'suggested',candidates:[{id:String(1000+i),name:'Nickname '+i,teamId:null,
    teamName:null,proMaps:3,localPlayerId:String(100+i)}]}));
}
test('Dawn Bulls registration shape with two local suggestions needs one confirmation and no role guesses',async({page})=>{
 const players=localFive();
 // Synthetic registration with the two observed display names and Steam IDs.
 players[3]!.name='Sanctity-';
 players[4]!.name='Se';
 Object.assign(players[3]!.candidates[0]!,{id:'392169957',name:'sanctity'});
 Object.assign(players[4]!.candidates[0]!,{id:'196400041',name:'Se'});
 await synthetic(page,true,{sharedRevision:0,players});
 let writes=0;
 await page.route('**/catalogue/confirm-accounts',async route=>{
  writes++;
  const req=route.request(),body=req.postDataJSON();
  expect(req.headers()['x-csrf-token']).toBe('synthetic');
  expect(body).toMatchObject({teamId:'75',providerTeamId:'75',teamProvider:'pandascore',sharedRevision:0,
   expectedRevision:0,confirmedByOwner:true,rosterSha256:sha,registrySha256:null});
  expect(body.roles).toBeUndefined();
  expect(body.players).toEqual(players.map((p,i)=>({providerPlayerId:p.providerPlayerId,
    localPlayerId:String(100+i),accountId:p.candidates[0]!.id,linkToken:sha})));
  return route.fulfill({json:{providerTeamId:'75',teamId:'5',teamName:'Synthetic Five',revision:1,recordedAt:now,
   players:players.map((p,i)=>({providerPlayerId:p.providerPlayerId,accountId:p.candidates[0]!.id,
    name:p.name,playerId:String(100+i),proMaps:0,identityStatus:'verified'})),
   usable:true,source:{provider:'local',fetchedAt:now,rosterFetchedAt:now,rosterSha256:sha,payloadSha256:sha}}});
 });
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 const quick=page.getByRole('region',{name:'Проверка аккаунтов'});
 await expect(quick).not.toContainText('Member 0');
 await expect(quick).toContainText('Sanctity-');
 await expect(quick).toContainText('ID 392169957');
 await expect(quick).toContainText('ID 196400041');
 expect(writes).toBe(0);
 await quick.getByRole('button',{name:'Подтвердить аккаунты'}).click();
 await expect(page.getByText(/Аккаунты пятёрки подтверждены/)).toBeVisible();
 expect(writes).toBe(1);
});
test('ambiguity requires a distinct explicit choice and stale links stop the save',async({page})=>{
 const players=localFive();
 players[4]!.status='ambiguous';
 players[4]!.candidates.push(players[0]!.candidates[0]!);
 await synthetic(page,true,{sharedRevision:0,players});
 await page.route('**/catalogue/confirm-accounts',route=>route.fulfill({status:409,
  json:{error:{code:'CONFLICT',message:'Заявка изменилась',requestId:'synthetic'}}}));
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 const save=page.getByRole('button',{name:'Подтвердить аккаунты',exact:true});
 await expect(save).toBeDisabled();
 await page.getByRole('radio',{name:/ID 1000/}).check();
 await expect(save).toBeDisabled();
 await page.getByRole('radio',{name:/ID 1004/}).check();
 await save.click();
 await expect(page.getByRole('button',{name:'Перечитать заявку'})).toBeVisible();
 await expect(save).toBeDisabled();
});
test('a missing candidate requires profile lookup',async({page})=>{
 const players=localFive();
 players[4]!.status='not_found';
 players[4]!.candidates=[];
 await synthetic(page,true,{sharedRevision:0,players});
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 const quick=page.getByRole('region',{name:'Проверка аккаунтов'});
 await expect(quick).toContainText('Укажите профиль ниже');
 await expect(quick.getByRole('button')).toBeDisabled();
});
test('existing shared five cannot be replaced by the shortcut',async({page})=>{
 await synthetic(page,true,{players:localFive()});
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 await expect(page.getByRole('button',{name:'Сохранить пятёрку и роли'})).toBeVisible();
 await expect(page.getByRole('region',{name:'Проверка аккаунтов'})).toHaveCount(0);
});
async function synthetic(page:Page,owner=true,extra:Record<string,unknown>={},stage=false,roleHeader='9'){
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 const players=Array.from({length:6},(_,i)=>({providerPlayerId:String(10+i),name:'Player '+i,linkToken:sha,status:'linked',
   ...(stage&&i===0?{stageConfirmation:{tournamentId:'71',checkedAt:now,proofSha256:sha,mapIds:['9001','9002'],days:2}}:{}),
   candidates:[{id:String(1000+i),name:'Player '+i,teamId:null,teamName:null,localPlayerId:String(100+i)}]}));
 const calls:string[]=[];
 let writes=0,previous='';
 await page.route('**/api/v1/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(path.endsWith('/auth/me'))return route.fulfill({json:{owner:{id:randomUUID(),login:'synthetic-review'},expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
  if(path.endsWith('/auth/access'))return route.fulfill({json:{role:owner?'owner':'user',canManageLineups:owner}});
  calls.push(path);
  if(path.endsWith('/catalogue/account-five'))return route.fulfill({json:{current:null}});
  if(path.endsWith('/preparation-inbox'))return route.fulfill({json:{checkedAt:now,activeStages:2,waitingStages:0,pendingChecks:writes===2?2:0,
    issues:writes===2?[]:['71','72'].map(tournamentId=>({tournamentId,label:'Event '+tournamentId,
     providerTeamId:'75',name:'Synthetic Five',checkedAt:now,reasons:['five_requires_selection']}))}});
  if(path.endsWith('/review-five'))return route.fulfill({json:{name:'Synthetic Five',fetchedAt:now,
    team:{providerTeamId:'75',rosterSha256:sha,registrySha256:null,revision:0,sharedRevision:1,generalRoleRevision:0,
     status:'review',players,binding:null,...extra}}});
  if(path.endsWith('/save-five')){
   expect(req.headers()['x-csrf-token']).toBe('synthetic');
   const body=req.postDataJSON();
   expect(body.saveScope).toBe(stage?'stage':undefined);
   expect(body.expectedRoleRevision).toBe(stage?0:3);
   expect(body.roles.map((p:{rolePos:number})=>p.rolePos)).toEqual([2,1,3,4,5]);
   expect(body.catalogue.players).toHaveLength(5);
   expect(body.catalogue.sharedRevision).toBe(1);
   if(++writes===1){
    previous=req.postData()!;
    return route.fulfill({status:503,json:{}});
   }
   expect(req.postData()).toBe(previous);
   return route.fulfill({headers:stage&&roleHeader?{'x-lineup-role-revision':roleHeader,'x-lineup-stage-check':sha}:{},
    json:{providerTeamId:'75',teamId:'5',teamName:'Synthetic Five',revision:1,recordedAt:now,
    players:body.catalogue.players.map((p:object,i:number)=>({...p,name:'Player '+i,playerId:String(100+i),proMaps:0,identityStatus:'verified'})),
    usable:true,source:{...(stage?{tournamentId:'71'}:{}),provider:'local',fetchedAt:now,rosterFetchedAt:now,rosterSha256:sha,payloadSha256:sha}}});
  }
  return route.fulfill({status:404,json:{}});
 });
 return calls;
}

for(const stage of [false,true])test('choose five, swap roles and retry the same save for '+(stage?'one stage':'future matches'),async({page})=>{
 const calls=await synthetic(page,true,{generalRoleRevision:3},stage);
 const item={teamId:'5',providerTeamId:'75',tournamentId:'71',bindingRevision:1,roleRevision:9,state:'full'};
 let snapshot:unknown={state:'pending',verifiedAt:null,items:[]};
 let polls=0;
 await page.route('**/api/v1/lineup-sync',route=>{
  polls++;
  return route.fulfill({json:snapshot});
 });
 if(stage)await page.clock.install({time:new Date(now)});
 await page.goto('/preparation');
 await expect(page.getByRole('heading',{name:'Synthetic Five'})).toHaveCount(1);
 await expect(page.getByRole('button',{name:'Проверить'})).toHaveCount(2);
 await page.getByLabel('Команда или турнир').fill('Event 72');
 await expect(page.getByRole('button',{name:'Проверить'})).toHaveCount(1);
 await page.getByLabel('Причина').selectOption({label:'Выберите пять игроков · 2'});
 await page.getByRole('button',{name:'Сбросить'}).click();
 expect(calls).toEqual(['/api/v1/upcoming/preparation-inbox']);
 await page.getByRole('button',{name:'Проверить'}).first().click();
 const save=page.getByRole('button',{name:'Сохранить пятёрку и роли'});
 const scope=page.getByLabel('Где применять пятёрку и роли');
 await expect(scope).toHaveValue(stage?'stage':'general');
 await scope.selectOption(stage?'general':'stage');
 await expect(page.getByText('Общая пятёрка и роли останутся прежними.',{exact:false})).toBeVisible({visible:!stage});
 await scope.selectOption(stage?'stage':'general');
 await expect(save).toBeDisabled();
 for(let i=0;i<5;i++){
  await page.getByRole('checkbox',{name:'Player '+i}).check();
  await page.getByRole('combobox',{name:'Роль Player '+i}).selectOption(String(i+1));
 }
 await page.getByRole('combobox',{name:'Роль Player 0'}).selectOption('2');
 await expect(page.getByRole('combobox',{name:'Роль Player 1'})).toHaveValue('1');
 await page.getByRole('checkbox',{name:'Player 5'}).check();
 await expect(save).toBeDisabled();
 await page.getByRole('checkbox',{name:'Player 5'}).uncheck();
 await save.click();
 await expect(page.getByRole('alert')).toContainText('Сохранение не подтверждено');
 expect(polls).toBe(0);
 await save.click();
 await expect(page.getByText(stage?'Пятёрка и роли сохранены только для этого этапа.':'Пятёрка и роли сохранены.',{exact:false})).toBeVisible();
 await expect(page.getByRole('heading',{name:'Synthetic Five'})).toHaveCount(0);
 await expect(page.getByText(/ожидают проверки 2/)).toBeVisible();
 const panel=page.getByRole('region',{name:'Передача составов на VPS'});
 if(!stage){
  await expect(panel).toHaveCount(0);
  expect(polls).toBe(0);
  return;
 }
 await expect(panel).toContainText('Synthetic Five · Event 71');
 await expect(panel).toContainText('Состав №1 · Роли №9');
 await expect(panel).toContainText('Ожидаем подтверждения VPS');
 const update=async(data:unknown,expected:string)=>{
  snapshot=data;
  await page.clock.fastForward(3100);
  await expect(panel).toContainText(expected);
 };
 const synced={state:'synced',verifiedAt:now,items:[item]};
 await update({...synced,items:[{...item,tournamentId:'72'},{...item,teamId:'6'},{...item,providerTeamId:'78'}]},
  'ещё нет подтверждённой передачи');
 await update({...synced,items:[{...item,roleRevision:8}]},'Редакции различаются');
 await update({...synced,state:'conflict'},'Конфликт при синхронизации');
 await update({...synced,state:'retry'},'повторится автоматически');
 await update({...synced,items:[{...item,bindingRevision:2}]},'более новая версия');
 await update({...synced,items:[{...item,state:'accounts'}]},'Подтвердите роли');
 await update({...synced,verifiedAt:null},'Ожидаем подтверждения VPS');
 await update(synced,'Передано в реестр VPS');
 await expect(panel).toContainText('Ожидаем проверки этой версии');
 const result={tournamentId:'71',providerTeamId:'75',stageCheck:sha,status:'ready',checkedAt:now,reasons:[]};
 let checks:unknown[]=[{...result,stageCheck:'b'.repeat(64)},{...result,tournamentId:'72'},{...result,providerTeamId:'76'}];
 let reads=0;
 await page.route('**/preparation-inbox?checks=1',route=>{
  reads++;
  return route.fulfill({json:{checkedAt:now,activeStages:2,waitingStages:0,pendingChecks:0,issues:[],checks}});
 });
 await page.getByRole('button',{name:'Обновить список'}).click();
 await expect.poll(()=>reads).toBe(1);
 await expect(page.getByRole('button',{name:'Обновить список'})).toBeEnabled();
 await expect(panel).toContainText('Передано в реестр VPS');
 await expect(panel).toContainText('Ожидаем проверки этой версии');
 checks=[{...result,status:'review',reasons:['identity_unverified']}];
 await page.clock.fastForward(61000);
 await expect(panel).toContainText('Не подтверждена принадлежность аккаунта игроку');
 checks=[result];
 await page.clock.fastForward(61000);
 await expect(panel).toContainText('Заявка проверена. Состав и роли готовы');
 await update({...synced,state:'conflict'},'Конфликт при синхронизации');
 await expect(panel).not.toContainText('Состав и роли готовы');
 await panel.getByRole('button',{name:/Скрыть статус/}).click();
 await expect(panel).toHaveCount(0);
 const stopped=polls;
 const readsBeforeClose=reads;
 await page.clock.fastForward(61000);
 expect(polls).toBe(stopped);
 expect(reads).toBe(readsBeforeClose);
});
test('a missing role revision never confirms stage delivery',async({page})=>{
 const calls=await synthetic(page,true,{},true,'');
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 for(let i=0;i<5;i++){
  await page.getByRole('checkbox',{name:'Player '+i}).check();
  await page.getByRole('combobox',{name:'Роль Player '+i}).selectOption(String(i+1));
 }
 await page.getByRole('combobox',{name:'Роль Player 0'}).selectOption('2');
 const save=page.getByRole('button',{name:'Сохранить пятёрку и роли'});
 await save.click();
 await expect(page.getByRole('alert')).toContainText('Сохранение не подтверждено');
 await save.click();
 await expect(page.getByText(/Не удалось сверить версию ролей/)).toBeVisible();
 expect(calls.some(path=>path.endsWith('/lineup-sync'))).toBe(false);
});
test('a saved stage decision can only be edited within the stage',async({page})=>{
 await synthetic(page,true,{roleRevision:2});
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 const scope=page.getByLabel('Где применять пятёрку и роли');
 await expect(scope).toHaveValue('stage');
 await expect(scope).toBeDisabled();
});
test('Steam refresh respects a pause, keeps roles on outages and stops on a changed registration',async({page})=>{
 await page.clock.install({time:new Date(now)});
 const map={status:'ready',mapId:'9001',startedAt:'2026-12-20T12:00:00.000Z',
  source:{provider:'valve',scope:'league_roster_only',leagueId:'888',seriesId:'66',fetchedAt:now,payloadSha256:sha},
  sides:['radiant','dire'].map((side,k)=>({side,externalTeamId:String(75+k),name:k?'Other':'Synthetic Five',
   players:Array.from({length:5},(_,i)=>({accountId:String(1000+5*k+i),name:null,persona:null,heroId:String(1+5*k+i)}))}))};
 const calls=await synthetic(page,true,{recentFives:[{count:2,side:'radiant',teamIds:['75'],leagueIds:['888'],
  checkedAt:now,map,labels:[]}],steamProgress:{status:'ready',asOf:now,
   pause:{reason:'provider',until:'2026-12-21T19:03:00.000Z'},accounts:[{accountId:'1000',state:'queued',at:null}]}});
 let checks=0;
 await page.route('**/catalogue/steam-progress',route=>route.fulfill({status:++checks===1?503:409,json:{}}));
 await page.goto('/preparation');
 await page.getByRole('button',{name:'Проверить'}).first().click();
 await page.getByText('Заявка, роли и поиск аккаунтов',{exact:true}).click();
 await page.getByRole('checkbox',{name:'Player 0'}).check();
 const position=page.getByRole('combobox',{name:'Роль Player 0'});
 await position.selectOption('4');
 await page.clock.fastForward(90000);
 expect(checks).toBe(0);
 await page.clock.fastForward(91000);
 await expect(page.getByText(/Не удалось обновить Steam/)).toBeVisible();
 await expect(position).toHaveValue('4');
 await page.clock.fastForward(121000);
 await expect(page.getByText(/Проверка этой заявки больше недоступна/)).toBeVisible();
 await page.clock.fastForward(600000);
 expect(checks).toBe(2);
 await expect(position).toHaveValue('4');
 expect(calls.filter(p=>p.endsWith('/review-five'))).toHaveLength(1);
 expect(calls.some(p=>p.endsWith('/save-five'))).toBe(false);
});
test('a reader cannot open the owner queue',async({page})=>{
 const calls=await synthetic(page,false);
 await page.goto('/preparation');
 await expect(page.getByText(/может только владелец/)).toBeVisible();
 expect(calls).toEqual([]);
});
