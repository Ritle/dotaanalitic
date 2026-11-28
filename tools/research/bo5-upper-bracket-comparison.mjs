import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const pins={
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  elo:['.tools/bo5-unified-23.json','c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a']
};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export function compareFinal(target,elo,group,audit) {
  assert(target.kind==='double_elimination' && target.bothVerified);
  assert.equal(elo.id,target.series);
  assert.equal(group.providerSeriesId,target.series);
  assert.equal(audit.providerSeriesId,target.series);
  assert.equal(elo.league,target.league);
  assert.equal(elo.start,target.cutoff);
  assert(group.bestOf===5 && audit.terminalObserved && audit.independence==='exposed');
  assert.equal(typeof elo.teamAWon,'boolean');
  assert.equal(elo.teamAWon,elo.teamAId===audit.observedWinnerTeamId);
  const first=group.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt))[0];
  assert.equal(first.id,elo.firstMap);
  assert.equal(first.startedAt,target.cutoff);
  const teams=new Map([[first.radiant,first.externalRadiant],[first.dire,first.externalDire]]);
  const [a,b]=[elo.teamAId,elo.teamBId].map(id=>teams.get(id));
  assert.deepEqual([a,b].sort(),target.teams.toSorted());
  const winner=teams.get(audit.observedWinnerTeamId);
  assert(winner===a || winner===b);
  assert.deepEqual(target.routes.map(r=>r.route).sort(),['lower','upper']);
  assert.deepEqual(target.routes.map(r=>r.team).sort(),target.teams.toSorted());
  assert(target.routes.every(r=>r.status==='verified' && Date.parse(r.endedAt)<Date.parse(target.cutoff)));
  const upper=target.routes.find(r=>r.route==='upper').team;
  const p=elo.researchSeriesProbability;
  assert(Number.isFinite(p) && p>=0 && p<=1);
  const favorite=p===0.5?null:p>0.5?a:b;
  return {series:target.series,league:target.league,edition:target.edition,upper,winner,
    probabilityUpper:a===upper?p:1-p,favorite,agreement:favorite===null?'tie':favorite===upper?'agree':'disagree'};
}

export function summarize(rows) {
  return {n:rows.length,upperWins:rows.filter(r=>r.winner===r.upper).length,
    eloCorrect:rows.filter(r=>r.winner===r.favorite).length,eloTies:rows.filter(r=>r.favorite===null).length};
}

async function run() {
  const [routes,elo,corpus]=await Promise.all(Object.values(pins).map(async ([path,digest])=>{
    const bytes=await readFile(path);
    assert.equal(sha(bytes),digest,path);
    return JSON.parse(bytes);
  }));
  const finals=new Map(elo.finals.map(e=>[e.id,e]));
  const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
  const audits=new Map(corpus.audit.rows.map(a=>[a.providerSeriesId,a]));
  assert.equal(routes.rows.length,23);
  assert.equal(finals.size,23);
  assert(routes.rows.every(r=>finals.has(r.series)));
  const rows=routes.rows.filter(r=>r.kind==='double_elimination' && r.bothVerified)
    .map(r=>compareFinal(r,finals.get(r.series),groups.get(r.series),audits.get(r.series)));
  assert.equal(rows.length,12);
  assert.equal(new Set(rows.map(r=>r.series)).size,12);
  const byAgreement=Object.fromEntries(['agree','disagree','tie'].map(k=>[k,summarize(rows.filter(r=>r.agreement===k))]));
  return {format:'bo5-upper-bracket-comparison-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'f639cad',inputs:pins,summary:summarize(rows),byAgreement,rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
