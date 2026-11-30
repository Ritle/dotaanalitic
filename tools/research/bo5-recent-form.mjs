import assert from 'node:assert/strict';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';

const days30 = 30n * 86400n * 1000000n;
const mean = values => values.length ? values.reduce((sum,v)=>sum+v,0)/values.length : null;
const accounts = team => team.map(p=>p.accountId).sort();
const fiveKey = ids => ids.join(',');
const later = (a,b) => a.end>b.end ? -1 : a.end<b.end ? 1 : a.id>b.id ? -1 : a.id<b.id ? 1 : 0;
function sample(rows) {
  return {mapIds:rows.map(row=>String(row.id)),score:mean(rows.map(row=>row.residual))};
}
export function favorite(a,b) {
  if (a===null || b===null) return null;
  return Math.abs(a-b)<=1e-12 ? 'tie' : a>b ? 'A' : 'B';
}

// The replay freezes both teams' ratings at historical map start. Consume the residual
// only for observations whose result was released strictly before this target.
export function recentForm(target) {
  const cutoff = BigInt(target.cutoffAtUs);
  const own = new Set(target.mapIds);
  const seen = new Set();
  const sides = [accounts(target.teamA),accounts(target.teamB)];
  assert(sides.every(side=>side.length===5) && new Set(sides.flat()).size===10);
  const byPlayer = new Map(sides.flat().map(id=>[id,[]]));
  const byFive = new Map(sides.map(side=>[fiveKey(side),[]]));
  function observe(entry,delta) {
    assert(entry.start<entry.end && entry.end<cutoff && !own.has(String(entry.id)));
    assert(!seen.has(entry.id));
    seen.add(entry.id);
    const radiantResidual = delta/V1_FEATURE_POLICY.k;
    assert(Number.isFinite(radiantResidual) && Math.abs(radiantResidual)<=1);
    for (const [team,residual] of [[entry.a,radiantResidual],[entry.b,-radiantResidual]]) {
      const ids = accounts(team);
      const row = {id:entry.id,end:entry.end,residual};
      for (const id of ids) byPlayer.get(id)?.push(row);
      if (entry.end>=cutoff-days30) byFive.get(fiveKey(ids))?.push(row);
    }
  }
  function finish() {
    const teams = sides.map(side=>{
      const players = side.map(account=>({account,...sample(byPlayer.get(account).toSorted(later).slice(0,20))}));
      return {players,playerScore:players.every(p=>p.score!==null)?mean(players.map(p=>p.score)):null,
        distinctPlayerMaps:new Set(players.flatMap(p=>p.mapIds)).size,
        five:sample(byFive.get(fiveKey(side)).toSorted(later))};
    });
    const [a,b] = teams;
    return {teamA:a,teamB:b,playerFavorite:favorite(a.playerScore,b.playerScore),
      fiveFavorite:favorite(a.five.score,b.five.score)};
  }
  return {observe,finish};
}

const methods = ['eloFavorite','playerFavorite','fiveFavorite'];
export function pickScores(rows,keys) {
  return Object.fromEntries(keys.map(key=>{
    const picked = rows.filter(r=>r[key]==='A'||r[key]==='B');
    const correct = picked.filter(r=>r[key]===r.winner).length;
    return [key,{picked:picked.length,correct,accuracy:picked.length?correct/picked.length:null,
      missing:rows.filter(r=>r[key]===null).length,ties:rows.filter(r=>r[key]==='tie').length}];
  }));
}
export function comparePicks(rows,before,after) {
  const paired=rows.filter(r=>['A','B'].includes(r[before]) && ['A','B'].includes(r[after]));
  const changed=paired.filter(r=>r[before]!==r[after]);
  return {paired:paired.length,changed:changed.map(r=>r.id),fixed:changed.filter(r=>r[after]===r.winner).length,
    introduced:changed.filter(r=>r[after]!==r.winner).length};
}

export function summarize(rows) {
  const shared = rows.filter(r=>methods.every(key=>['A','B'].includes(r[key])));
  const comparisons = {};
  for (const key of methods.slice(1)) {
    const {paired,changed,fixed,introduced}=comparePicks(rows,'eloFavorite',key);
    const eloCorrect=rows.filter(r=>['A','B'].includes(r.eloFavorite) && r.eloFavorite===r.winner && ['A','B'].includes(r[key])).length;
    comparisons[key]={paired,eloCorrect,changed,fixed,introduced};
  }
  return {n:rows.length,all:pickScores(rows,methods),shared:{n:shared.length,scores:pickScores(shared,methods)},comparisons};
}
