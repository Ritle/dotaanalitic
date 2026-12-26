import {test,expect,type Page} from '@playwright/test';
import {syntheticRoleReport} from '../../../../tests/helpers/account-role-report';
import type {AccountFivePreparation} from '../../../api/src/modules/upcoming/account-five-contract';
const at='2026-12-26T10:00:00.000Z',sha='a'.repeat(64);
function ready(team:number,basis:'owner'|'statistical'):AccountFivePreparation{
 const players=Array.from({length:5},(_,i)=>({accountId:String(team*100+i),name:'Synthetic '+team+'-'+i}));
 return {status:'ready',reasons:[],revision:2,checkedAt:at,players,basis,
  roles:players.map((p,i)=>({accountId:p.accountId,rolePos:i+1})),
  ...(basis==='statistical'?{report:syntheticRoleReport(players.map(p=>p.accountId),2,at)}:{})};
}
async function setup(page:Page){
 let preparation=ready(75,'statistical'),inboxReads=0;
 const requests:string[]=[],opponents=[{providerTeamId:'75',name:'Synthetic Alpha'},{providerTeamId:'76',name:'Synthetic Beta'}];
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname;requests.push(request.method()+' '+path);
  if(path.endsWith('/auth/me'))return route.fulfill({json:{owner:{id:'00000000-0000-4000-8000-000000000001',login:'synthetic'},expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
  if(path.endsWith('/auth/access'))return route.fulfill({json:{role:'owner',canManageLineups:true}});
  if(path.endsWith('/reviewed-organization-stages'))return route.fulfill({json:[]});
  if(path.endsWith('/preparation-inbox')){
   inboxReads++;
   return route.fulfill({json:{checkedAt:at,activeStages:1,waitingStages:0,pendingChecks:0,
    issues:preparation.status==='ready'?[]:[{tournamentId:'71',providerTeamId:'75',label:'Synthetic event',name:'Synthetic Alpha',checkedAt:at,reasons:preparation.reasons}],
    automaticReady:preparation.basis==='statistical'?[{tournamentId:'71',providerTeamId:'75',label:'Synthetic event',name:'Synthetic Alpha',preparation}]:[]}});
  }
  if(path.endsWith('/upcoming/tournaments'))return route.fulfill({json:[{id:'71',label:'Synthetic event',opponents,
   matches:[{providerMatchId:'700',scheduledAt:at,opponents}]}]});
  if(path.endsWith('/tournaments/71'))return route.fulfill({json:{status:'ready',computedAt:at,expiresAt:'2099-01-01T00:00:00.000Z',retryAt:null,refreshing:false,configured:true,reason:null,
   snapshot:{data:opponents.map(p=>({...p,players:[]})),source:{provider:'pandascore',adapterVersion:'synthetic',endpoint:'/tournaments/71/rosters',fetchedAt:at,knownAt:null,payloadSha256:sha,attempts:1,rateLimitRemaining:null}}}});
  if(path.endsWith('/catalogue/prepare')){
   const team=path.split('/teams/')[1]!.split('/')[0]!,value=team==='75'?preparation:ready(76,'owner');
   return route.fulfill({json:{providerTeamId:team,rosterSha256:sha,registrySha256:null,revision:0,players:[],binding:null,status:value.status==='ready'?'ready':'review',accountPreparation:value}});
  }
  return route.fulfill({status:404,json:{error:{code:'SYNTHETIC_UNEXPECTED'}}});
 });
 return {requests,get inboxReads(){return inboxReads;},set(value:AccountFivePreparation){preparation=value;}};
}
test('tournament shows five ordered automatic roles, owner priority and direct match access without confirmation',async({page})=>{
 const fixture=await setup(page);
 await page.goto('/tournament-rosters/71');
 const alpha=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Synthetic Alpha',exact:true})});
 await expect(alpha).toContainText('Пятёрка и роли готовы автоматически');
 await expect(alpha.locator('dt')).toHaveText(['Carry','Mid','Offlane','SemiSupport','Hard Support']);
 await expect(alpha).toContainText('3 из 3 карт');
 await expect(alpha).not.toContainText('Требуется подтверждение');
 await expect(alpha).not.toHaveClass(/attention/);
 await expect(alpha.getByRole('link',{name:/Открыть матч/})).toHaveAttribute('href','/upcoming?match=700');
 await expect(page.getByText('Пятёрки готовы 2 из 2 · требуют внимания 0',{exact:false})).toBeVisible();
 await expect(page.getByText('✓ Роли пятёрки подтверждены владельцем',{exact:true})).toBeVisible();
 fixture.set({...ready(75,'statistical'),status:'review',basis:null,reasons:['entrant_overlap'],roles:undefined,report:undefined});
 await page.reload();await expect(alpha).toContainText('Аккаунт выбран у нескольких участников');
 await expect(alpha).toHaveClass(/attention/);
 await expect(alpha.getByRole('link',{name:/Проверить роли/})).toBeVisible();
 expect(fixture.requests.filter(r=>r.startsWith('POST')&&!r.endsWith('/catalogue/prepare'))).toEqual([]);
});
test('inbox separates automatic readiness and returns expired roles to review without writes',async({page})=>{
 const fixture=await setup(page);await page.clock.install({time:new Date(at)});
 await page.goto('/preparation');
 await expect(page.getByRole('heading',{name:'Требуют внимания · 0'})).toBeVisible();
 await page.getByText('Готовы автоматически · 1',{exact:true}).click();
 await expect(page.getByRole('region',{name:'Готовность выбранной пятёрки'})).toContainText('3 из 3 карт');
 await expect(page.getByRole('button',{name:'Проверить',exact:true})).toHaveCount(0);
 fixture.set({...ready(75,'statistical'),status:'review',basis:null,reasons:['roles_missing'],roles:undefined,report:undefined});
 await page.clock.fastForward(60001);
 await expect(page.getByRole('heading',{name:'Требуют внимания · 1'})).toBeVisible();
 await expect(page.getByText('Готовы автоматически · 1',{exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Проверить',exact:true})).toBeVisible();
 expect(fixture.inboxReads).toBe(2);expect(fixture.requests.filter(r=>r.startsWith('POST'))).toEqual([]);
});
