import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const url='https://api.pandascore.co/matches/1268718';
assert(process.env.PANDASCORE_API_TOKEN);
const res=await fetch(url,{headers:{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(30000)});
assert.equal(res.status,200);
const bytes=Buffer.from(await res.arrayBuffer()), m=JSON.parse(bytes);
assert(m.id===1268718 && m.serie_id===9857 && m.number_of_games===3);
const report={url,fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(bytes).digest('hex'),
  id:String(m.id),fixtureStart:m.begin_at,games:m.games.map(g=>({position:g.position,start:g.begin_at}))};
await writeFile('docs/evidence/s3-09-wallachia-s6-map-clocks.json',JSON.stringify(report,null,2)+'\n',{flag:'wx'});
