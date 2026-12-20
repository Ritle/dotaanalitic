import {test,expect} from '@playwright/test';
test('history separates source recovery, supports pagination and retains unknown earlier periods',async({page})=>{
 let calls=0,writes=0,mode='available';const at=new Date().toISOString();
 const entry=(id:string,target:string,kind:string,previous:string|null,current:string)=>({
  id,observedAt:at,recordedAt:at,changes:[{target,kind,previous,current,detail:kind==='error'?'source_problem':'source_changed'}]});
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',r=>{
  const url=new URL(r.request().url()),p=url.pathname;
  if(r.request().method()!=='GET')writes++;
  if(p.endsWith('/auth/me'))return r.fulfill({json:{owner:{id:'00000000-0000-4000-8000-000000000001',login:'synthetic-history'},expiresAt:'2099-01-01T00:00:00Z',csrfToken:'synthetic'}});
  if(p.endsWith('/auth/access'))return r.fulfill({json:{role:'owner',canManageLineups:true}});
  if(p.endsWith('/monitoring/history')){
   calls++;if(mode==='failed')return r.abort('failed');
   if(mode==='unavailable')return r.fulfill({json:{status:'unavailable',readAt:at,reason:'history_unavailable'}});
   const old=url.searchParams.has('beforeId');
   return r.fulfill({json:{status:'available',readAt:at,
    items:old?[entry('1','monitor','started',null,'ok')]:
     [entry('9007199254740994','fissure-2027-january','recovered','problem','ok'),
      entry('9007199254740993','dreamleague-31','error','ok','problem')],
    nextBeforeId:old?null:'9007199254740993'}});
  }
  if(p.endsWith('/monitoring'))return r.fulfill({json:{status:'unavailable',readAt:at,reason:'not_configured'}});
  return r.fulfill({json:{items:[],nextCursor:null}});
 });
 await page.goto('/monitoring');
 const panel=page.getByRole('region',{name:'История состояния источников',exact:true});
 await expect(panel.getByRole('row').filter({hasText:'FISSURE'})).toContainText('Восстановлено');
 await expect(panel.getByRole('row').filter({hasText:'DreamLeague 31'})).toContainText('Ошибка');
 await expect(panel).toContainText('Предыдущие сбои не восстанавливались');
 await panel.getByRole('button',{name:'Более ранние события'}).click();
 await expect(panel.getByRole('row').filter({hasText:'Служба мониторинга'})).toContainText('Первое наблюдение');
 await panel.getByRole('button',{name:'Более новые события'}).click();
 await expect(panel.getByText('Восстановлено',{exact:true})).toBeVisible();
 mode='failed';await panel.getByRole('button',{name:'Обновить историю'}).click();
 await expect(panel.getByRole('alert')).toContainText('Не удалось прочитать историю');
 mode='unavailable';await panel.getByRole('button',{name:'Обновить историю'}).click();
 await expect(panel.getByRole('status')).toContainText('История сейчас недоступна');
 expect(calls).toBeGreaterThanOrEqual(4);expect(writes).toBe(0);
});
