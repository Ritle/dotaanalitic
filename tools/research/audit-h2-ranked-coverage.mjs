// Upper-bound screen on exposed H2 cohorts. Match start is the latest possible draft cutoff.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';

const files={};
function load(path) {
  const bytes=readFileSync(path);
  files[path]=createHash('sha256').update(bytes).digest('hex');
  return JSON.parse(bytes);
}
const development=load('.tools/s304-hero-dataset-r1/dataset.json').rows.filter(row=>row.pairedEligible);
const blast=load('.tools/blast-ix-h2-diagnostic-20261122-r3/details.json').collected;
const db=new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
try {
  const {rows:snapshots}=await db.query(`SELECT id::text,account_id::text,provider,fetched_at,recorded_at,
    payload->>'adapterVersion' adapter,jsonb_array_length(payload->'maps') games
    FROM ranked_practice_observations ORDER BY recorded_at,id`);
  const usable=snapshots.filter(s=>s.provider==='opendota' && s.adapter==='ranked-practice-reader-v2' && s.games>0);
  const before=(s,start)=>s.fetched_at.getTime()<start && s.recorded_at.getTime()<start;
  assert(development.length && blast.length);
  assert.equal(new Set(development.map(r=>r.matchId)).size,development.length);
  assert.equal(new Set(blast.map(r=>r.id)).size,blast.length);
  const byWindow={};
  for(const row of development) {
    const start=Date.parse(row.startedAt);
    assert(Number.isFinite(start));
    const group=byWindow[row.nominalWindow]??={maps:0,mapsWithAnyPriorSnapshot:0};
    group.maps++;
    if(snapshots.some(s=>before(s,start))) group.mapsWithAnyPriorSnapshot++;
  }
  const accounts=new Set();
  let anyAccountMaps=0,anyUsableMaps=0,allTenUsableMaps=0,matchedSlots=0;
  for(const map of blast) {
    const start=map.startTime*1000;
    assert(Number.isSafeInteger(start) && start>0);
    const ids=map.players.map(p=>String(p.accountId));
    assert(ids.length===10 && new Set(ids).size===10 && ids.every(id=>/^[1-9]\d*$/.test(id)));
    ids.forEach(id=>accounts.add(id));
    const has=(pool,id)=>pool.some(s=>s.account_id===id && before(s,start));
    if(ids.some(id=>has(snapshots,id))) anyAccountMaps++;
    const matched=ids.filter(id=>has(usable,id)).length;
    matchedSlots+=matched;
    if(matched>0) anyUsableMaps++;
    if(matched===10) allTenUsableMaps++;
  }
  console.log(JSON.stringify({format:'h2-ranked-coverage-audit-v1',files,snapshots,
    development:{maps:development.length,lastStart:development.map(r=>r.startedAt).sort().at(-1),byWindow},
    blast:{maps:blast.length,uniqueAccounts:accounts.size,anyAccountMaps,anyUsableMaps,allTenUsableMaps,matchedSlots},
    basis:'necessary conditions only: saved before map start and verified source account overlap; draft cutoff may be earlier',
    trainingPerformed:false},null,2));
} finally {await db.end();}

