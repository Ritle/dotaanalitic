import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const pins={
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  comparison:['.tools/s3-09-bo5-upper-bracket-comparison.json','b034e5b6da52bfc1d94314aee3696601ed091c1ea1a07baaddbdfdb113e779ad']
};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export function measureRest(final,result) {
  assert(final.kind==='double_elimination' && final.bothVerified);
  assert(final.series===result.series && final.league===result.league && final.teams.includes(result.winner));
  assert.deepEqual(final.routes.map(r=>r.route).sort(),['lower','upper']);
  assert.deepEqual(final.routes.map(r=>r.team).sort(),final.teams.toSorted());
  const gaps=Object.fromEntries(final.routes.map(r=>{
    assert(r.status==='verified' && typeof r.endedAt==='string');
    const seconds=(Date.parse(final.cutoff)-Date.parse(r.endedAt))/1000;
    assert(Number.isSafeInteger(seconds) && seconds>0);
    return [r.route,{team:r.team,series:r.series,endedAt:r.endedAt,seconds}];
  }));
  assert.equal(gaps.upper.team,result.upper);
  const differenceSeconds=gaps.upper.seconds-gaps.lower.seconds;
  const longerRest=differenceSeconds===0?'tie':differenceSeconds>0?'upper':'lower';
  return {series:final.series,league:final.league,edition:final.edition,cutoff:final.cutoff,
    ...gaps,differenceSeconds,longerRest,winner:result.winner};
}

async function run() {
  const [routes,comparison]=await Promise.all(Object.values(pins).map(async ([path,digest])=>{
    const bytes=await readFile(path);
    assert.equal(sha(bytes),digest,path);
    return JSON.parse(bytes);
  }));
  const selected=routes.rows.filter(r=>r.kind==='double_elimination' && r.bothVerified);
  const byId=new Map(comparison.rows.map(r=>[r.series,r]));
  assert.equal(selected.length,12);
  assert.equal(new Set(selected.map(r=>r.series)).size,12);
  assert.equal(byId.size,12);
  const rows=selected.map(r=>measureRest(r,byId.get(r.series)));
  const summary=Object.fromEntries(['upper','lower','tie'].map(k=>[k,rows.filter(r=>r.longerRest===k).length]));
  const differences=rows.map(r=>r.differenceSeconds).sort((a,b)=>a-b);
  return {format:'bo5-finalist-rest-v1',purpose:'development_only',registration:'0f21c70',
    independent:false,deployable:false,inputs:pins,summary:{
      finals:rows.length,longerRest:summary,upperWins:rows.filter(r=>r.upper.team===r.winner).length,
      advantageSeconds:{min:differences[0],median:(differences[5]+differences[6])/2,max:differences.at(-1)}
    },rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
