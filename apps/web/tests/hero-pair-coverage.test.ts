import {describe,expect,it} from 'vitest';
import type {HeroPairStat} from '@dota/contracts';
import {heroPairCoverage} from '../src/hero-pair-coverage';

const hero=(teamSlot:'A'|'B',heroId:number)=>({teamSlot,heroId,rolePos:1,name:String(heroId)});
const pair=(teamSlot:'A'|'B'|null,a:number,b:number,nRaw:number):HeroPairStat=>({
  kind:teamSlot===null?'enemy':'ally',teamSlot,heroA:hero(teamSlot??'A',a),heroB:hero(teamSlot??'B',b),
  nRaw,wins:0,winRate:nRaw?0:null,
  // Coverage deliberately depends only on raw observations, regardless of priors or weights.
  smoothing:{status:'available',estimate:.8,priorOnly:true},
  weighted:{status:'computed_candidate',rate:.8,nEff:20},
} as HeroPairStat);
const input=(a:number,b:number)=>({
  heroes:[...Array.from({length:a},(_,i)=>hero('A',i+1)),...Array.from({length:b},(_,i)=>hero('B',i+6))],
  allies:[] as HeroPairStat[],enemies:[] as HeroPairStat[],
});
describe('observed combination coverage',()=>{
 it('reports the smallest observed sample per side and direction without summing overlaps',()=>{
  const report=input(5,5);
  report.allies=[pair('A',1,2,70),pair('A',1,3,3),pair('B',6,7,9),pair('A',2,3,0)];
  report.enemies=[pair(null,1,6,12),pair(null,2,7,2),pair(null,1,7,0)];
  expect(heroPairCoverage(report)).toMatchObject({alliesA:{minMaps:3},alliesB:{minMaps:9},enemies:{minMaps:2}});
 });
 it('keeps an absent sample unknown and distinguishes one observed loss from no games',()=>{
  expect(heroPairCoverage(input(0,0))).toMatchObject({alliesA:{minMaps:null},alliesB:{minMaps:null},enemies:{minMaps:null}});
  const report=input(5,5);report.allies=[pair('A',1,2,1)];report.enemies=[pair(null,1,6,0)];
  expect(heroPairCoverage(report)).toMatchObject({alliesA:{minMaps:1},alliesB:{minMaps:null},enemies:{minMaps:null}});
 });
 it('uses the smaller duplicate sample regardless of row order or ally orientation',()=>{
  const report=input(5,5);
  report.allies=[pair('A',1,2,70),pair('A',2,1,1)];
  report.enemies=[pair(null,1,6,12),pair(null,1,6,2)];
  expect(heroPairCoverage(report)).toMatchObject({alliesA:{known:1,minMaps:1},enemies:{known:1,minMaps:2}});
  const before=heroPairCoverage(report);report.allies.reverse();report.enemies.reverse();
  expect(heroPairCoverage(report)).toEqual(before);
 });
 it('uses the full draft denominators and counts combinations once instead of summing maps',()=>{
  const report=input(5,5);
  report.allies=[pair('A',1,2,70),pair('A',2,1,1),pair('B',6,7,2),pair('A',1,3,0)];
  report.enemies=[pair(null,1,6,9),pair(null,1,6,1),pair(null,2,7,0)];
  expect(heroPairCoverage(report)).toMatchObject({complete:true,alliesA:{known:1,possible:10},alliesB:{known:1,possible:10},enemies:{known:1,possible:25}});
 });
 it('counts possible combinations only among selected heroes for an incomplete or empty draft',()=>{
  expect(heroPairCoverage(input(2,3))).toMatchObject({complete:false,heroesA:2,heroesB:3,
   alliesA:{known:0,possible:1},alliesB:{known:0,possible:3},enemies:{known:0,possible:6}});
  expect(heroPairCoverage(input(0,1))).toMatchObject({alliesA:{possible:0},alliesB:{possible:0},enemies:{possible:0}});
 });
 it('does not count a prior or experimental estimate without raw observations',()=>{
  const report=input(5,5);report.allies=[pair('A',1,2,0)];report.enemies=[pair(null,1,6,0)];
  expect(heroPairCoverage(report).alliesA.known).toBe(0);
  expect(heroPairCoverage(report).enemies.known).toBe(0);
 });
 it('ignores combinations outside the draft and keeps enemy direction A to B',()=>{
  const report=input(2,2);
  report.allies=[pair('A',1,99,1),pair('A',1,1,1),pair('B',1,2,1)];
  report.enemies=[pair(null,6,1,2),pair(null,1,99,1),pair(null,1,6,1)];
  expect(heroPairCoverage(report)).toMatchObject({alliesA:{known:0},alliesB:{known:0},enemies:{known:1}});
 });
 it('counts all 45 combinations when each has observations, including observed zero wins',()=>{
  const report=input(5,5);
  for(const side of ['A','B'] as const){
   const ids=report.heroes.filter(h=>h.teamSlot===side).map(h=>h.heroId);
   report.allies.push(...ids.flatMap((id,i)=>ids.slice(i+1).map(other=>pair(side,id,other,1))));
  }
  report.enemies=report.heroes.filter(h=>h.teamSlot==='A').flatMap(a=>report.heroes.filter(h=>h.teamSlot==='B').map(b=>pair(null,a.heroId,b.heroId,1)));
  expect(heroPairCoverage(report)).toMatchObject({alliesA:{known:10},alliesB:{known:10},enemies:{known:25}});
 });
});
