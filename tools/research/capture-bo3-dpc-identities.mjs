import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {createDatabase,sql,readAccountEvidence,resolveIdentity} from '../../packages/db/dist/index.js';

const [path,...extra] = process.argv.slice(2);
assert(path && !extra.length,'Expected a new output path');
const load = async name => JSON.parse(await readFile('.tools/'+name+'.json'));
const dpc = await load('s3-09-bo3-dpc-history-input'), target = await load('s3-09-bo3-earlier-elo-input');
const slots = dpc.batches.flatMap(b => JSON.parse(b.body).rows.flatMap(m => m.slots ?? []));
const accounts = [...new Set([...slots,...target.accounts.rows].map(p => p.account_id)
  .filter(id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && BigInt(id)<4294967295n))].sort();
const db = createDatabase(process.env.DATABASE_URL);
try {
  const snapshot = await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    // Include alternative accounts even when they never played in this DPC corpus.
    const {rows} = await sql`SELECT external_account_id AS id FROM player_account_evidence
      UNION SELECT external_account_id FROM player_external_accounts WHERE provider IN ('opendota','stratz')
      ORDER BY id`.execute(tx);
    const evidence = (await readAccountEvidence(tx,rows.map(r => r.id))).sort((a,b) => a.observationId.localeCompare(b.observationId));
    const byAccount = Object.groupBy(evidence,r => r.externalAccountId);
    const byPlayer = Object.groupBy(evidence.filter(r => r.status === 'verified'),r => r.playerId);
    const identities = accounts.map(account => {
      const {playerId,status,observationIds} = resolveIdentity(byAccount[account] ?? [],account,null);
      const multi = playerId && new Set(byPlayer[playerId].map(r => r.externalAccountId)).size > 1;
      return {account,playerId,status:multi ? 'multiple_accounts' : status,observationIds};
    });
    const inventory = await sql`SELECT extract(year from started_at)::int AS year, count(*)::int AS pro_maps
      FROM matches WHERE is_pro IS TRUE AND started_at < '2024-01-01T00:00:00Z' GROUP BY 1 ORDER BY 1`.execute(tx);
    return {format:'bo3-dpc-current-identities-v1',observedAt:new Date().toISOString(),canonicalHistory:inventory.rows,
      evidenceSha256:createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),identities};
  });
  await writeFile(path,JSON.stringify(snapshot)+'\n',{flag:'wx'});
} finally { await db.destroy(); }
