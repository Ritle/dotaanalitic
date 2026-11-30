import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {archive} from './bo3-development-recency.mjs';
import {comparePicks,favorite,pickScores} from './bo5-recent-form.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const coverageInput=['.tools/s309-bo3-form-opponent-coverage-r1.json','e324906bf0b19a10a1c04dd5db0a2fbf724ac0c64a67ece8f30eefd98ff3122e'];
const mean=xs=>xs.reduce((sum,x)=>sum+x,0)/xs.length;

function mapResidual(map,outcome,target) {
  assert(outcome?.isPro===true && typeof outcome.teamAWon==='boolean');
  assert.equal(outcome.matchId,map.id);
  assert(outcome.seriesKey!=='opendota:'+target.id && map.id!==target.firstMap);
  assert.equal(outcome.startedAtUs,map.start);
  assert.equal(outcome.completedAtUs,map.end);
  assert(BigInt(map.start)<BigInt(map.end) && BigInt(map.end)<BigInt(target.cutoff));
  const accounts=[outcome.teamA,outcome.teamB].map(side=>side.map(p=>p.accountId).sort());
  assert.deepEqual(accounts,map.sides.map(s=>s.accounts.toSorted()),'historical side mismatch');
  assert(Number.isFinite(map.expectedA) && map.expectedA>=0 && map.expectedA<=1);
  return Number(outcome.teamAWon)-map.expectedA;
}

export function scoreTeam(players,original,maps,outcomes,target) {
  assert.equal(players.length,5);
  const scores=players.map(({account,games},i)=>{
    assert.equal(original.players[i].account,account);
    assert.deepEqual(games.map(g=>g.id),original.players[i].mapIds);
    assert(games.length<=20 && new Set(games.map(g=>g.id)).size===games.length);
    const kept=games.filter(g=>g.both);
    const residuals=kept.map(({id})=>{
      const map=maps.get(id);
      const side=map.sides.findIndex(s=>s.accounts.includes(account));
      assert(side>=0,'player absent from historical map');
      const residual=mapResidual(map,outcomes.get(id),target);
      return side===0?residual:-residual;
    });
    const score=residuals.length>=5?mean(residuals):null;
    if (score!==null && kept.length===games.length) {
      assert(Math.abs(score-original.players[i].score)<1e-12,'unfiltered player score drift');
    }
    return {account,usedMapIds:kept.map(g=>g.id),score};
  });
  return {players:scores,score:scores.every(p=>p.score!==null)?mean(scores.map(p=>p.score)):null};
}

export function summarize(rows) {
  return {n:rows.length,scores:pickScores(rows,['elo','original','filtered']),
    eloToOriginal:comparePicks(rows,'elo','original'),eloToFiltered:comparePicks(rows,'elo','filtered'),
    originalToFiltered:comparePicks(rows,'original','filtered')};
}

export async function evaluate() {
  const coverage=await pinned(...coverageInput);
  const parent=await pinned(...coverage.source);
  const outcomes=archive(await pinned(...parent.inputs.expanded)).byId;
  const byId=new Map(parent.rows.filter(r=>r.baseline).map(r=>[r.seriesId,r]));
  assert.deepEqual(coverage.rows.map(r=>r.id),[...byId.keys()]);
  assert.equal(coverage.minimum,5);
  const rows=[],excluded=[];
  for (const target of coverage.rows) {
    const saved=byId.get(target.id);
    assert.equal(saved.edition,target.edition);
    assert.equal(saved.cutoffAtUs,target.cutoff);
    const maps=new Map(target.maps.map(m=>[m.id,m]));
    const teams=target.players.map((side,i)=>scoreTeam(side,saved.baseline[i===0?'teamA':'teamB'],maps,
      outcomes,{id:target.id,firstMap:saved.firstMap,cutoff:target.cutoff}));
    if (teams.some(t=>t.score===null)) {
      excluded.push(target.id);
      continue;
    }
    const filtered=favorite(teams[0].score,teams[1].score);
    assert(['A','B'].includes(saved.winner));
    rows.push({id:target.id,edition:target.edition,cutoff:target.cutoff,teams,
      elo:saved.baseline.eloFavorite,original:saved.baseline.playerFavorite,filtered,winner:saved.winner});
  }
  const editions=Object.fromEntries([...Map.groupBy(rows,r=>r.edition)].map(([id,group])=>[id,summarize(group)]));
  assert.deepEqual(Object.fromEntries(Object.entries(editions).map(([k,v])=>[k,v.n])),{'19696':59,'19719':40,'19785':14});
  assert.equal(rows.length,coverage.summary.both.thresholds[5].series);
  assert.equal(excluded.length,15);
  return {format:'bo3-filtered-form-v1',registration:'98fbcc3',purpose:'development_only',independent:false,deployable:false,
    inputs:{coverage:coverageInput,form:coverage.source,outcomes:parent.inputs.expanded},
    historyPolicy:coverage.historyPolicy,minimumQualifiedMaps:5,overall:summarize(rows),editions,excluded,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [path,...extra]=process.argv.slice(2);
  assert(path && !extra.length,'expected a new output path');
  const report=await evaluate(),body=JSON.stringify(report)+'\n';
  await writeFile(path,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(report.overall.scores));
}
