const discovery = new Set(['od','odLive','valve','stratz']);
const provider = route => route.replace(/(Detail|Live)$/,'');
const asSeconds = (at,end) => at && end ? Math.round((Date.parse(at)-Date.parse(end))/1000) : null;

export function summarize(input, plan) {
  const rows = input.slice().sort((a,b)=>a.at.localeCompare(b.at));
  const seenIds = new Set();
  const positions = new Map(), nativePositions = new Map();
  for (const r of rows) {
    for (const m of r.value?.maps ?? []) {
      if (discovery.has(r.route) && m.native) seenIds.add(m.native);
      if (r.route !== 'valve' || !m.key || !m.native) continue;
      if (!positions.has(m.key)) positions.set(m.key,new Set());
      if (!nativePositions.has(m.native)) nativePositions.set(m.native,new Set());
      positions.get(m.key).add(m.native);
      nativePositions.get(m.native).add(m.key);
    }
  }
  const groups = [...new Set([...rows.map(r=>r.route)])];
  const calls = Object.fromEntries(groups.map(route=>{
    const calls = rows.filter(r=>r.route===route);
    const usable=calls.filter(r=>r.value);
    const gaps=usable.slice(1).map((r,i)=>asSeconds(r.at,usable[i].at));
    return [route,{attempts:calls.length,usable:usable.length,firstUsableAt:usable[0]?.at??null,
      maxDiscoveryGapSeconds:!route.endsWith('Detail') && gaps.length ? Math.max(...gaps) : null,
      statuses:[...new Set(calls.map(r=>r.status))],errors:[...new Set(calls.map(r=>r.error).filter(Boolean))]}];
  }));
  const maps = [...seenIds].map(native=>{
    const keys = [...(nativePositions.get(native)??[])];
    const key = keys.length===1 && positions.get(keys[0]).size===1 ? keys[0] : null;
    const belongs = (r,m) => m.native===native || (r.route==='panda' && key && m.key===key);
    const observations = rows.flatMap(r=>(r.value?.maps??[]).filter(m=>belongs(r,m)).map(m=>({r,m})));
    const endings = [...new Set(observations.filter(x=>x.r.route==='panda').map(x=>x.m.endedAt).filter(Boolean))];
    const endedAt = endings.length===1 ? endings[0] : null;
    const providers = {};
    for (const name of ['valve','od','stratz','panda']) {
      const values = observations.filter(x=>provider(x.r.route)===name);
      function first(predicate) {
        const x = values.find(predicate);
        if (!x) return null;
        const previous = rows.findLast(r=>r.at<x.r.sent && r.route===x.r.route &&
          r.target===x.r.target && (r.value || (r.target && r.status===404)) &&
          !(r.value?.maps??[]).some(m=>belongs(r,m) && predicate({r,m})));
        return {at:x.r.at,route:x.r.route,previousMissAt:previous?.at??null};
      }
      const result = first(x=>x.m.winner);
      providers[name] = {
        ownGameId:first(x=>name==='panda' && x.m.key===key),
        nativeId:first(x=>x.m.native && !x.r.route.endsWith('Detail')),
        winner:result,observedWinnerIds:[...new Set(values.map(x=>x.m.winner).filter(Boolean))],
        winnerAfterPandaEndSeconds:asSeconds(result?.at,endedAt),
        tenPlayersAndHeroes:first(x=>x.m.detail),
        finalKdaAndGpm:first(x=>x.m.stats),
        goldByMinute:first(x=>x.m.parsed)
      };
    }
    const firstWinnerAt = Object.values(providers).map(p=>p.winner?.at).filter(Boolean).sort()[0]??null;
    for(const p of Object.values(providers)){
      p.winnerAfterFirstObservedSeconds=asSeconds(p.winner?.at,firstWinnerAt);
    }
    return {native,position:key,positionConflict:keys.length>1 || keys.some(k=>positions.get(k).size>1),
      firstWinnerAt,pandaEnd:endedAt,pandaEndConflict:endings.length>1,providers};
  });
  const pandaGames = plan.games.map((id,i)=>{
    const key=String(i+1), panda=rows.filter(r=>r.route==='panda');
    return {position:key,gameId:id,
      firstObserved:panda.find(r=>r.value?.maps.some(m=>m.key===key))?.at??null,
      firstWinner:panda.find(r=>r.value?.maps.some(m=>m.key===key && m.winner))?.at??null};
  });
  return {format:'bo3-provider-observation-v1',edition:plan.edition,league:plan.league,fixture:plan.fixture,series:plan.series,
    start:rows.length?rows.map(r=>r.sent).sort()[0]:null,last:rows.at(-1)?.at??null,
    seriesFinishedSeen:rows.find(r=>r.route==='panda' && r.value?.terminal)?.at??null,
    cadenceSeconds:plan.intervalSeconds,calls,pandaGames,maps};
}
