import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';

const now='2026-12-21T19:00:00.000Z',sha='a'.repeat(64);
async function synthetic(page:Page,owner=true,extra:Record<string,unknown>={},stage=false){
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
   return route.fulfill({json:{providerTeamId:'75',teamId:'5',teamName:'Synthetic Five',revision:1,recordedAt:now,
    players:body.catalogue.players.map((p:object,i:number)=>({...p,name:'Player '+i,playerId:String(100+i),proMaps:0,identityStatus:'verified'})),
    usable:true,source:{...(stage?{tournamentId:'71'}:{}),provider:'local',fetchedAt:now,rosterFetchedAt:now,rosterSha256:sha,payloadSha256:sha}}});
  }
  return route.fulfill({status:404,json:{}});
 });
 return calls;
}

for(const stage of [false,true])test('choose five, swap roles and retry the same save for '+(stage?'one stage':'future matches'),async({page})=>{
 const calls=await synthetic(page,true,{generalRoleRevision:3},stage);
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
 await save.click();
 await expect(page.getByText(stage?'Пятёрка и роли сохранены только для этого этапа.':'Пятёрка и роли сохранены.',{exact:false})).toBeVisible();
 await expect(page.getByRole('heading',{name:'Synthetic Five'})).toHaveCount(0);
 await expect(page.getByText(/ожидают проверки 2/)).toBeVisible();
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
