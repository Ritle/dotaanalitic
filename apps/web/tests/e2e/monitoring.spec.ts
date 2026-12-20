import {test,expect} from '@playwright/test';
import {syntheticMonitoring} from '../../../../tests/fixtures/monitoring';
test('saved H2 status displays unknown counts, failures and stale data without provider writes',async({page})=>{
 let calls=0,writes=0,mode='available';const fixture=syntheticMonitoring();
 await page.route('**/health',r=>r.fulfill({json:{status:'ok'}}));
 await page.route('**/api/v1/**',r=>{
  const p=new URL(r.request().url()).pathname;
  if(r.request().method()!=='GET')writes++;
  if(p.endsWith('/auth/me'))return r.fulfill({json:{owner:{id:'00000000-0000-4000-8000-000000000001',login:'synthetic-monitor'},expiresAt:'2099-01-01T00:00:00Z',csrfToken:'synthetic'}});
  if(p.endsWith('/auth/access'))return r.fulfill({json:{role:'owner',canManageLineups:true}});
  if(p.endsWith('/monitoring')){
   calls++;if(mode==='network')return r.abort('failed');
   if(mode==='unset')return r.fulfill({json:{status:'unavailable',readAt:new Date().toISOString(),reason:'not_configured'}});
   return r.fulfill({json:{status:'available',readAt:new Date().toISOString(),
    publicationStale:mode==='stale',pollOverdue:mode==='stale',
    snapshot:mode==='stale'?{...fixture,timer:'inactive',enabled:false,service:'failed',lastPoll:{...fixture.lastPoll,
     editions:fixture.lastPoll.editions.map(e=>({...e,health:'incomplete',provider:'source_check_incomplete'}))}}:fixture}});
  }
  return r.fulfill({json:{items:[],nextCursor:null}});
 });
 await page.goto('/monitoring');
 await expect(page.getByRole('heading',{name:'Состояние источников',exact:true})).toBeVisible();
 await expect(page.getByText('Таймер активен',{exact:true})).toBeVisible();
 await expect(page.getByRole('row').filter({hasText:'DreamLeague 31'})).toContainText('Нет сведений');
 await expect(page.getByRole('region',{name:'Состояние источников',exact:true}).getByRole('status')).toContainText('Число будущих встреч остаётся неизвестным');
 mode='stale';await page.getByRole('button',{name:'Обновить статус'}).click();
 await expect(page.getByText('Последний запуск мониторинга завершился ошибкой.')).toBeVisible();
 await expect(page.getByText('Сводка давно не обновлялась.',{exact:false})).toBeVisible();
 await expect(page.getByText('Автоматический опрос остановлен или отключён.')).toBeVisible();
 mode='network';await page.getByRole('button',{name:'Обновить статус'}).click();
 await expect(page.getByText('Не удалось прочитать состояние.',{exact:false})).toBeVisible();
 mode='unset';await page.getByRole('button',{name:'Обновить статус'}).click();
 await expect(page.getByRole('region',{name:'Состояние источников',exact:true}).getByRole('status')).toContainText('Чтение общего статуса ещё не подключено');
 expect(calls).toBe(4);expect(writes).toBe(0);
});
