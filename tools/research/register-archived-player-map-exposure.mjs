import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {combineSeriesExposure} from './review-series-exposure.mjs';
import {readScope} from './backfill-shared-player-history.mjs';
import {sha} from './exposure-ledger-core.mjs';

// Each map was already opened in a dated development or roster review.
// Register only a named detail whose retained bytes match that earlier review.
const [scopePath]=process.argv.slice(2);
assert.equal(process.argv.length,3,'expected SCOPE.json');
assert(process.env.RESEARCH_DATABASE_URL);
const wanted=new Set((await readScope(scopePath)).originallyMissing),mapIds=new Set(),seriesKeys=new Set(),inputs={};
async function pinned(key,path,digest){
  const bytes=await readFile(path);assert.equal(sha(bytes),digest);
  inputs[key]=digest;return JSON.parse(bytes);
}
function add(id,body){
  assert.equal(String(body.match_id),id);mapIds.add(id);
  if(body.series_id!=null && String(body.series_id)!=='0'){
    const series=String(body.series_id);assert.match(series,/^[1-9]\d*$/);
    seriesKeys.add(JSON.stringify(['opendota',series]));
  }
}
const premier=await pinned('premier','docs/evidence/s3-09-bo3-premier-map-details.json','ff24189b9c8c900268109cffc81f61303314a46109b7355669c2647224b2da6b');
for(const row of premier.details){
  const id=String(row.projection.match_id);if(!wanted.has(id))continue;
  assert.equal(row.source.endpoint,'/matches/'+id);assert.equal(sha(JSON.stringify(row.projection)),row.projectionSha256);
  add(id,row.projection);
}
for(const [key,name,dir,digest] of [
  ['four','s309-dl30-four-roster-review-r1','dl30-four-receipts','be0b295e6e774733b7e0979d25e853f70475f313ef8664ad6b7c466834c8db68'],
  ['three','s309-dl30-expected-roster-review-r1','dl30-three-receipts','edebea36f1a296bcf36e55b11823b344e0fa52c48f18beb9e6d873222a673928'],
  ['fifteen','s309-dl30-roster-cross-check-r1','dl30-fifteen-receipts','10bfc20dce34140e95d417a0f729cdeaa99a24e1264fc1853daf7dddba21d05d']
]){
  const review=await pinned(key,'.tools/'+name+'.json',digest);
  for(const [label,source] of Object.entries(review.sources)){
    const id=label.match(/^map-(\d+)$/)?.[1];if(!wanted.has(id))continue;
    assert.equal(source.url,'https://api.opendota.com/api/matches/'+id);
    const local=JSON.parse(await readFile('.tools/'+dir+'/'+label+'.json','utf8'));
    assert.deepEqual(local.source,source);assert.equal(sha(JSON.stringify(local.rows)),source.rawSha256);
    add(id,local.rows);
  }
}
inputs.adapter=sha(await readFile(new URL(import.meta.url)));
inputs.scope=sha(await readFile(scopePath));
const result=await combineSeriesExposure({mapIds:[...mapIds].sort(),seriesKeys:[...seriesKeys].sort()},inputs,process.env.RESEARCH_DATABASE_URL);
for(const id of mapIds)assert(result.known.mapIds.includes(id));
console.log(JSON.stringify({verifiedMapIds:mapIds.size,verifiedSeries:seriesKeys.size,revisions:result.revisions.length}));
