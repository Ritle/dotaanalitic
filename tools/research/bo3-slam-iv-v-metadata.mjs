import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
const url = new URL('https://api.opendota.com/api/explorer');
url.searchParams.set('sql',`SELECT leagueid,match_id::text,series_id::text,series_type,start_time
FROM matches WHERE leagueid IN (17419,17420) ORDER BY leagueid,start_time,match_id LIMIT 1001`);
const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
assert.equal(response.status,200);
const bytes = Buffer.from(await response.arrayBuffer()), body=JSON.parse(bytes);
assert.equal(body.err,null);
assert(body.rows.length>0 && body.rows.length<1001);
for (const row of body.rows) assert.deepEqual(Object.keys(row).sort(),['leagueid','match_id','series_id','series_type','start_time']);
await writeFile('docs/evidence/s3-09-slam-iv-v-metadata.json',JSON.stringify({url:url.href,fetchedAt:new Date().toISOString(),
  payloadSha256:createHash('sha256').update(bytes).digest('hex'),rows:body.rows})+'\n',{flag:'wx'});
console.log('Map IDs captured',body.rows.length);
