// Locate only the playoff pairing disclosed in a search result title and its antecedents.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const url = new URL('https://api.opendota.com/api/explorer');
url.searchParams.set('sql', `SELECT m.match_id::text, m.series_id::text, m.start_time,
 r.name AS radiant, d.name AS dire FROM matches m
 LEFT JOIN teams r ON r.team_id=m.radiant_team_id LEFT JOIN teams d ON d.team_id=m.dire_team_id
 WHERE m.leagueid=18375 AND m.series_type=1 AND (lower(r.name) IN ('team spirit','gaimin gladiators')
 OR lower(d.name) IN ('team spirit','gaimin gladiators')) ORDER BY m.start_time,m.match_id LIMIT 201`);
const res = await fetch(url, {redirect:'error',signal:AbortSignal.timeout(25000)});
assert.equal(res.status,200);
const bytes=Buffer.from(await res.arrayBuffer()),data=JSON.parse(bytes);
assert.equal(data.err,null);
assert(data.rows.length>0 && data.rows.length<201);
for (const r of data.rows) assert.deepEqual(Object.keys(r).sort(),['dire','match_id','radiant','series_id','start_time']);
const rows=data.rows.map(r=>({map:r.match_id,series:r.series_id,start:r.start_time,
  clubs:[r.radiant,r.dire].map(n=>n?.toLowerCase()).filter(n=>['team spirit','gaimin gladiators'].includes(n)).sort()}));
assert(rows.every(r=>r.clubs.length));
const report={url:url.href,fetchedAt:new Date().toISOString(),sha256:createHash('sha256').update(bytes).digest('hex'),rows};
await writeFile('docs/evidence/s3-09-ewc-pairing-ids.json',JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log('Series with both teams:',[...new Set(rows.filter(r=>r.clubs.length===2).map(r=>r.series))]);
