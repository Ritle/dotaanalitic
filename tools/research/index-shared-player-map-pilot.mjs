import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {SharedPlayerMapRegistry} from '../../packages/ingestion/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';

const [file,...extra]=process.argv.slice(2);
assert(file && !extra.length && process.env.RESEARCH_DATABASE_URL, 'Expected pilot package and registry connection');
const bytes=await readFile(file);
assert.equal(sha(bytes),'33403b8a97689af19b58b6c6fb48679c03142a937592148cb7061a864a0cbee1');
const pack=JSON.parse(bytes);
const db=createDatabase(process.env.RESEARCH_DATABASE_URL);
try {
  const registry=new SharedPlayerMapRegistry(db);
  const ids=pack.maps.map(m=>m.id);
  const before=await registry.find(ids);
  for(const row of pack.maps){
    if(before.has(row.id))continue;
    await registry.publish({format:'shared-player-map-v1',matchId:row.id,
      fetchedAt:row.source.fetchedAt,originalSha256:row.source.payloadSha256,projection:row.projection});
  }
  const after=await registry.find(ids);
  for(const id of ids)assert(after.has(id));
  console.log(JSON.stringify({alreadyIndexed:before.size,indexed:after.size}));
} finally { await db.destroy(); }
