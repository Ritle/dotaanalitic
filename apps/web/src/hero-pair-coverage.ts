import type {HeroMatchupReport} from '@dota/contracts';

type CoverageInput=Pick<HeroMatchupReport,'heroes'|'allies'|'enemies'>;
export function heroPairCoverage(report:CoverageInput){
  const sides={A:new Set<number>(),B:new Set<number>()};
  for(const hero of report.heroes)sides[hero.teamSlot].add(hero.heroId);
  const known={A:new Set<string>(),B:new Set<string>(),enemy:new Set<string>()};
  for(const pair of report.allies){
    const side=pair.teamSlot;
    if(pair.kind!=='ally'||side===null||pair.nRaw<=0||pair.heroA.heroId===pair.heroB.heroId)continue;
    if(sides[side].has(pair.heroA.heroId)&&sides[side].has(pair.heroB.heroId)){
      known[side].add([pair.heroA.heroId,pair.heroB.heroId].sort((a,b)=>a-b).join('/'));
    }
  }
  for(const pair of report.enemies){
    if(pair.kind==='enemy'&&pair.nRaw>0&&sides.A.has(pair.heroA.heroId)&&sides.B.has(pair.heroB.heroId)){
      known.enemy.add(pair.heroA.heroId+'/'+pair.heroB.heroId);
    }
  }
  const a=sides.A.size,b=sides.B.size;
  return {heroesA:a,heroesB:b,complete:a===5&&b===5,
    alliesA:{known:known.A.size,possible:a<2?0:a*(a-1)/2},
    alliesB:{known:known.B.size,possible:b<2?0:b*(b-1)/2},
    enemies:{known:known.enemy.size,possible:a*b}};
}
