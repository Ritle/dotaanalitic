import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../../packages/db/dist/index.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const slots=[0,1,2,3,4,128,129,130,131,132];

// Repair only the reviewed PC1 batch. The current owner is not an as-of roster observation.
export function planSlot(link,rows,receipts,identities) {
  const {matchId,slots:[target]}=link;
  assert.equal(link.slots.length,1);
  assert(target.sourceSlot && rows.every(r=>r.map===matchId && r.ready));
  assert.deepEqual(rows.map(r=>r.slot),slots);
  const row=rows.find(r=>r.slot===target.slot);
  assert(row && row.account===target.account,'slot drift');
  const owner=identities.get(row.account);
  assert(owner?.status==='verified' && owner.playerId && owner.availability==='current_identity','unverified owner');
  assert(row.player===null || row.player===owner.playerId,'occupied slot');
  for(const other of rows) {
    if(other===row)continue;
    assert(other.account!==row.account && other.player!==owner.playerId &&
      identities.get(other.account)?.playerId!==owner.playerId,'duplicate account or player');
  }
  assert(receipts.length>0 && receipts.every(r=>r.map===matchId && r.accepted &&
    r.positions.length===1 && r.positions[0].slot===row.slot && r.positions[0].account===row.account),
    'missing or inconsistent OpenDota receipt');
  return {matchId,slot:row.slot,account:row.account,player:owner.playerId,proofs:owner.observationIds,
    revision:row.revision,receipts:receipts.map(r=>r.id),pending:row.player===null};
}

async function inspect(tx,links,reviewOnly=false) {
  const ids=[...new Set(links.map(x=>x.matchId))];
  const {rows}=await sql`SELECT m.id AS map,mp.player_slot AS slot,mp.player_id AS player,
      mp.source_account_id::text AS account,m.data_revision::text AS revision,
      (m.is_pro IS TRUE AND m.detail_status='complete' AND m.ingest_state='accepted'
        AND mp.side=CASE WHEN mp.player_slot<5 THEN 'radiant' ELSE 'dire' END
        AND NOT EXISTS (SELECT 1 FROM training_dataset_maps d WHERE d.match_id=m.id)) AS ready
    FROM matches m JOIN match_players mp ON mp.match_id=m.id WHERE m.id=ANY(${ids}::bigint[])
    ORDER BY m.id,mp.player_slot`.execute(tx);
  const accounts=[...new Set(rows.map(r=>r.account).filter(Boolean))].sort();
  const evidence=await readAccountEvidence(tx,accounts);
  const identities=new Map(accounts.map(a=>[a,resolveIdentity(evidence,a,null)]));
  const {rows:receipts}=await sql`SELECT id,canonical_match_id AS map,
      (status='accepted' AND provider_match_id=canonical_match_id::text) AS accepted,
      (SELECT jsonb_agg(jsonb_build_object('slot',(p->>'player_slot')::int,'account',p->>'account_id'))
        FROM jsonb_array_elements(source_payload->'players') p) AS positions
    FROM provider_ingest_receipts WHERE canonical_match_id=ANY(${ids}::bigint[]) AND provider='opendota'
    ORDER BY id`.execute(tx);
  return links.map(link=>{
    const {slot,account}=link.slots[0];
    const proofs=receipts.filter(r=>r.map===link.matchId).map(r=>({...r,
      positions:r.positions.filter(p=>p.slot===slot || p.account===account)}));
    try {return planSlot(link,rows.filter(r=>r.map===link.matchId),proofs,identities);}
    catch(error) {
      if(!reviewOnly || !(error instanceof assert.AssertionError))throw error;
      return {matchId:link.matchId,slot,account,blocked:true};
    }
  });
}

// No write path for additional candidates. Repeated matches may have multiple empty slots.
export async function scan(db) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {rows}=await sql`SELECT mp.match_id AS map,mp.player_slot AS slot,mp.source_account_id::text AS account
      FROM match_players mp JOIN matches m ON mp.match_id=m.id
      WHERE m.is_pro IS TRUE AND m.detail_status='complete' AND m.ingest_state='accepted'
        AND mp.player_id IS NULL AND mp.source_account_id IS NOT NULL
      ORDER BY mp.match_id,mp.player_slot`.execute(tx);
    const accounts=[...new Set(rows.map(r=>r.account))];
    const evidence=await readAccountEvidence(tx,accounts);
    const owners=new Set(accounts.filter(a=>resolveIdentity(evidence,a,null).status==='verified'));
    const links=rows.filter(r=>owners.has(r.account)).map(r=>({
      matchId:r.map,slots:[{slot:r.slot,account:r.account,sourceSlot:true}]
    }));
    return {checkedAt:new Date().toISOString(),purpose:'review_only',empty:rows.length,
      accounts:accounts.length,verified:owners.size,candidates:await inspect(tx,links,true)};
  });
}

export async function recover(db,expected=null) {
  const {links}=JSON.parse(await readFile(new URL('../../../docs/evidence/s3-09-history-8482.json',import.meta.url)));
  assert.equal(digest(links),'60892ac2d23daf807e16ca6a0ab9ebce2cea48e55dcf7c6b22d8646a66bed67c');
  return db.transaction().setIsolationLevel('serializable').execute(async tx=>{
    await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
    if(expected!==null) {
      await sql`LOCK TABLE player_account_evidence,player_external_accounts,provider_ingest_receipts,
        training_dataset_maps IN SHARE MODE`.execute(tx);
      await sql`LOCK TABLE matches,match_players IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
    } else await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const plan=await inspect(tx,links),pending=plan.filter(p=>p.pending);
    const before=digest(plan);
    if(expected!==null && pending.length) {
      assert.equal(before,expected,'reviewed plan changed');
      for(const p of pending) {
        const change=await sql`UPDATE match_players SET player_id=${p.player}
          WHERE match_id=${p.matchId} AND player_slot=${p.slot}
          AND source_account_id=${p.account} AND player_id IS NULL RETURNING match_id`.execute(tx);
        assert.equal(change.rows.length,1);
        const revision=await sql`UPDATE matches SET data_revision=data_revision+1,updated_at=now()
          WHERE id=${p.matchId} AND data_revision=${p.revision} RETURNING id`.execute(tx);
        assert.equal(revision.rows.length,1);
      }
      const after=await inspect(tx,links);
      assert.deepEqual(after,plan.map(p=>({...p,pending:false,
        revision:String(BigInt(p.revision)+(p.pending?1n:0n))})));
    }
    return {checkedAt:new Date().toISOString(),before,checked:plan.length,pending:pending.length,
      changed:expected===null?0:pending.length,plan};
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [, ,mode,expected]=process.argv;
  assert((['scan','check'].includes(mode) && process.argv.length===3) ||
    (mode==='apply' && process.argv.length===4 && /^[0-9a-f]{64}$/.test(expected)));
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const db=createDatabase(url.href);
  try {console.log(JSON.stringify(mode==='scan'?await scan(db):await recover(db,expected)));}
  finally {await db.destroy();}
}
