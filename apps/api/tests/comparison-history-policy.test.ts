import {test,expect} from 'vitest';
import {needsComparisonHistory,comparisonHistoryOptions,comparisonHistoryIsStale} from '../src/modules/history/comparison-history-contract';
test('automatic history checks global normalized pro coverage, not zero caused by comparison filters',()=>{
 expect(needsComparisonHistory([5,6,8,10,5])).toBe(false);expect(needsComparisonHistory([5,5,0,5,5])).toBe(true);expect(needsComparisonHistory([5,5,4,5,5])).toBe(true);
 expect(comparisonHistoryOptions).toEqual({windowDays:365,maxMaps:25});
});
test('unknown or incomplete coverage never claims readiness',()=>{
 expect(needsComparisonHistory([null,5,5,5,5])).toBe(true);expect(needsComparisonHistory([])).toBe(true);
});
test('old maps need refresh, a recent completed search covers inactive players, and boundary is strict',()=>{
 const now='2026-12-20T12:00:00.000Z',old=Array(5).fill('2026-11-20T12:00:00.000Z'),fresh=Array(5).fill('2026-12-20T10:00:00.000Z');
 expect(comparisonHistoryIsStale(old,null,now)).toBe(true);
 expect(comparisonHistoryIsStale(old,'2026-12-20T10:00:00.000Z',now)).toBe(false);
 expect(comparisonHistoryIsStale(old,'2026-12-19T12:00:00.000Z',now)).toBe(true);
 expect(comparisonHistoryIsStale(old,'2026-12-21T12:00:00.000Z',now)).toBe(true);
 expect(comparisonHistoryIsStale(fresh,null,now)).toBe(false);
 expect(comparisonHistoryIsStale([...fresh.slice(1),null],null,now)).toBe(true);
 expect(comparisonHistoryIsStale([null,null,null,null,null],null,now)).toBe(true);
});
