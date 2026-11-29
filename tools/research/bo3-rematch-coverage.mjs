import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const inputSha256='d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f';
const editions=new Map([['19696',59],['19719',55],['19785',14]]);

export function priorRematches(target,history,excludedEditions=new Set()) {
  return history.filter(series=>
    series.id!==target.id &&
    !excludedEditions.has(series.league) &&
    BigInt(series.end)<BigInt(target.cutoff) &&
    target.keys.every(key=>series.keys.includes(key))
  ).map(series=>series.id).sort();
}

function summarize(rows,mode) {
  const counts=rows.map(row=>row[mode].length);
  return {
    targets:rows.length,
    withPrior:counts.filter(count=>count>0).length,
    distinctPairs:new Set(rows.filter(row=>row[mode].length).map(row=>row.pairKey)).size,
    distinctPriorSeries:new Set(rows.flatMap(row=>row[mode])).size,
    withAtLeastThree:counts.filter(count=>count>=3).length,
    totalLinks:counts.reduce((sum,count)=>sum+count,0),
    maxPrior:Math.max(...counts)
  };
}

export function evaluateCoverage(bytes) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'),inputSha256);
  const input=JSON.parse(bytes);
  assert.equal(input.format,'series-five-history-v1');
  assert.equal(input.purpose,'development_only');
  const targets=input.rows.filter(row=>row.bestOf===3);
  assert.equal(targets.length,128);
  assert.equal(new Set(targets.map(row=>row.id)).size,targets.length);
  assert.equal(new Set(input.accepted.map(row=>row.id)).size,input.accepted.length);
  const excludedEditions=new Set(editions.keys());
  const rows=targets.map(target=>{
    const accounts=target.keys.flatMap(key=>key.split('/'));
    assert(target.keys.length===2 && target.keys.every(key=>key.split('/').length===5));
    assert.equal(new Set(accounts).size,10);
    const frozen=priorRematches(target,input.accepted,excludedEditions);
    const rolling=priorRematches(target,input.accepted);
    for(const [mode,ids] of [['frozen',frozen],['rolling',rolling]]) {
      const [first,second]=target[mode].map(side=>new Set(side));
      assert.deepEqual(ids,[...first.intersection(second)].sort());
    }
    const pairKey=target.keys.toSorted().join('|');
    return {id:target.id,league:target.league,cutoff:target.cutoff,pairKey,frozen,rolling};
  });
  const groups=[['all',rows],...[...editions].map(([league,count])=>{
    const group=rows.filter(row=>row.league===league);
    assert.equal(group.length,count);
    return [league,group];
  })];
  const coverage=Object.fromEntries(groups.map(([key,group])=>[key,{
    frozen:summarize(group,'frozen'),rolling:summarize(group,'rolling')
  }]));
  return {format:'bo3-rematch-coverage-v1',purpose:input.purpose,availability:input.availability,inputSha256,coverage,rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [input,output]=process.argv.slice(2);
  assert(input && output,'Usage: node tools/research/bo3-rematch-coverage.mjs <input.json> <output.json>');
  const result=evaluateCoverage(await readFile(input));
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(result.coverage,null,2));
}
