import {expect,test} from 'vitest';
import {rosterSearchStatus} from '../src/roster-preparation';

test('completed searches, deferred searches and provider failures have different messages',()=>{
 expect(rosterSearchStatus({status:'not_found'})).toBe('Совпадений не найдено. Укажите ID или ссылку на профиль.');
 expect(rosterSearchStatus({status:'not_found',reason:'external_search_deferred'})).toBe('Поиск по нику ещё не выполнен.');
 expect(rosterSearchStatus({status:'source_unavailable',reason:'source_unavailable'})).toBe('Источник поиска временно недоступен. Повторите позже.');
});
test('older deferred status remains readable and partial source failure does not hide a suggestion',()=>{
 expect(rosterSearchStatus({status:'source_unavailable',reason:'external_search_deferred'})).toBe('Поиск по нику ещё не выполнен.');
 expect(rosterSearchStatus({status:'suggested',reason:'source_unavailable'})).toBe('Проверьте предложенный аккаунт');
 expect(rosterSearchStatus({status:'ambiguous'})).toBe('Выберите один из найденных аккаунтов');
 expect(rosterSearchStatus({status:'linked'})).toBe('Аккаунт подтверждён');
});
