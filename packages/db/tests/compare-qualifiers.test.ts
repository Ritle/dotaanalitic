import {describe,expect,it} from 'vitest';
import {compareQualifierMaps,reviewedQualifierIds} from '../src/compare-qualifiers.js';
import type {CompareRequest} from '@dota/contracts';

const accounts=['139937922','111114687','138543123','173978074','320252024'];
const five=accounts.map((_,i)=>({playerId:String(i+1),rolePos:i+1,isStandin:false}));
const identities=new Map(accounts.map((account,i)=>[account,{playerId:String(i+1),status:'verified'}]));
const period={teamAId:'1',teamBId:'2',lineupA:five,lineupB:[],fromAt:'2026-09-01T00:00:00.000Z',cutoffAt:'2026-12-02T00:00:00.000Z'};
const snapshot='2026-12-02T15:00:00.000Z';
function rows(team:string|null='9640842',filters:Partial<CompareRequest>={},league?:string|null,exclude=new Set<string>()){
  return compareQualifierMaps(team,league,{...period,...filters},snapshot,filters.lineupA??five,identities,[],exclude);
}
describe('reviewed closed qualifier maps',()=>{
  it('uses native organizations and sides, and recomputes overlap for the requested five',()=>{
    expect(rows()?.map(m=>[m.won,m.matchingPlayers])).toEqual([[true,4],[false,4],[false,4]]);
    expect(rows('5017210')?.map(m=>m.won)).toEqual([false,true,true]);
    expect(rows(null)).toBeNull();
    expect(rows('1')).toEqual([]);
    const unresolved=five.map((p,i)=>({...p,playerId:i===1?null:p.playerId}));
    expect(rows('9640842',{lineupA:unresolved})?.map(m=>m.matchingPlayers)).toEqual([null,null,null]);
    const actual=new Map(identities).set('150961567',{playerId:'6',status:'verified'});
    const changed=five.map((p,i)=>i===2?{...p,playerId:'6'}:p);
    expect(compareQualifierMaps('9640842',undefined,period,snapshot,changed,actual,[],new Set())?.map(m=>m.matchingPlayers)).toEqual([5,5,5]);
  });
  it('honours source revision, period, league, patch and already professional or disputed map IDs',()=>{
    expect(new Set(reviewedQualifierIds).size).toBe(reviewedQualifierIds.length);
    expect(rows('9640842',{cutoffAt:'2026-10-17T07:52:06.000Z'})).toEqual([]);
    expect(rows('9640842',{fromAt:'2026-10-17T08:16:00.000Z'},'20389',new Set(['9048758065']))?.map(m=>m.matchId)).toEqual(['9048812069']);
    expect(rows('9640842',{},null)).toEqual([]);
    expect(rows('9640842',{},'20359')).toEqual([]);
    expect(rows('9640842',{patchId:'1'})).toEqual([]);
    expect(compareQualifierMaps('9640842',undefined,period,period.cutoffAt,five,identities,[],new Set())).toEqual([]);
  });
});
