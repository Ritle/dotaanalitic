import type {HeroMatchupReport} from '@dota/contracts';

type CoverageInput=Pick<HeroMatchupReport,'heroes'|'allies'|'enemies'>;
export function heroPairCoverage(report:CoverageInput){
  const sides={A:new Set<number>(),B:new Set<number>()};
  for(const hero of report.heroes)sides[hero.teamSlot].add(hero.heroId);
  const known={A:new Map<string,number>(),B:new Map<string,number>(),enemy:new Map<string,number>()};
  const remember=(pairs:Map<string,number>,key:string,n:number)=>pairs.set(key,Math.min(pairs.get(key)??n,n));
  const minimum=(pairs:Map<string,number>)=>pairs.size?Math.min(...pairs.values()):null;
  for(const pair of report.allies){
    const side=pair.teamSlot;
    if(pair.kind!=='ally'||side===null||pair.nRaw<=0||pair.heroA.heroId===pair.heroB.heroId)continue;
    if(sides[side].has(pair.heroA.heroId)&&sides[side].has(pair.heroB.heroId)){
      remember(known[side],[pair.heroA.heroId,pair.heroB.heroId].sort((a,b)=>a-b).join('/'),pair.nRaw);
    }
  }
  for(const pair of report.enemies){
    if(pair.kind==='enemy'&&pair.nRaw>0&&sides.A.has(pair.heroA.heroId)&&sides.B.has(pair.heroB.heroId)){
      remember(known.enemy,pair.heroA.heroId+'/'+pair.heroB.heroId,pair.nRaw);
    }
  }
  const a=sides.A.size,b=sides.B.size;
  return {heroesA:a,heroesB:b,complete:a===5&&b===5,
    alliesA:{known:known.A.size,possible:a<2?0:a*(a-1)/2,minMaps:minimum(known.A)},
    alliesB:{known:known.B.size,possible:b<2?0:b*(b-1)/2,minMaps:minimum(known.B)},
    enemies:{known:known.enemy.size,possible:a*b,minMaps:minimum(known.enemy)}};
}
