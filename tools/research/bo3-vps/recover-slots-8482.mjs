import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../../packages/db/dist/index.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const slots=[0,1,2,3,4,128,129,130,131,132];

// The current owner is not an as-of roster observation.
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
  const {rows:canonical}=await sql`SELECT id,opendota_account_id::text AS account FROM players
    WHERE id=ANY(${[...identities.values()].map(x=>x.playerId).filter(Boolean)}::bigint[])`.execute(tx);
  const primary=new Map(canonical.map(p=>[p.id,p.account]));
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
    try {
      const item=planSlot(link,rows.filter(r=>r.map===link.matchId),proofs,identities);
      assert.equal(primary.get(item.player),account,'not the primary Steam32');
      return item;
    }
    catch(error) {
      if(!reviewOnly || !(error instanceof assert.AssertionError))throw error;
      return {matchId:link.matchId,slot,account,blocked:true};
    }
  });
}

// Count maps, not observations. Single gaps require nine different existing players.
export function reviewQueue(rows,statuses) {
  const queue=[];
  for(const [account,items] of Map.groupBy(rows,r=>r.account)) {
    const status=statuses.get(account);
    if(status==='verified')continue;
    assert(status==='unknown' || status==='conflict');
    const maps=new Set(items.map(r=>r.map));
    const singleGaps=new Set(items.filter(r=>r.singleGap).map(r=>r.map));
    queue.push({account,status,maps:maps.size,singleGaps:singleGaps.size});
  }
  return queue.sort((a,b)=>b.singleGaps-a.singleGaps || b.maps-a.maps || a.account.localeCompare(b.account));
}

// The scanner never writes. A separate transaction must reproduce the reviewed plan.
export async function scan(db,onlyAccounts=null) {
  const read=async tx=>{
    const {rows}=await sql`SELECT mp.match_id AS map,mp.player_slot AS slot,mp.source_account_id::text AS account,
        (SELECT count(*)=10 AND count(DISTINCT p.player_id)=9
          FROM match_players p WHERE p.match_id=mp.match_id) AS "singleGap"
      FROM match_players mp JOIN matches m ON mp.match_id=m.id
      WHERE m.is_pro IS TRUE AND m.detail_status='complete' AND m.ingest_state='accepted'
        AND mp.player_id IS NULL AND mp.source_account_id IS NOT NULL
        ${onlyAccounts===null?sql``:sql`AND mp.source_account_id::text=ANY(${onlyAccounts}::text[])`}
      ORDER BY mp.match_id,mp.player_slot`.execute(tx);
    const accounts=[...new Set(rows.map(r=>r.account))];
    const evidence=await readAccountEvidence(tx,accounts);
    const statuses=new Map(accounts.map(a=>[a,resolveIdentity(evidence,a,null).status]));
    const owners=new Set(accounts.filter(a=>statuses.get(a)==='verified'));
    const links=rows.filter(r=>owners.has(r.account)).map(r=>({
      matchId:r.map,slots:[{slot:r.slot,account:r.account,sourceSlot:true}]
    }));
    const candidates=await inspect(tx,links,true);
    const blockedMaps=new Set(candidates.filter(p=>p.blocked).map(p=>p.matchId));
    return {checkedAt:new Date().toISOString(),purpose:'review_only',empty:rows.length,
      accounts:accounts.length,verified:owners.size,blockedMaps:[...blockedMaps],review:reviewQueue(rows,statuses),
      planDigest:candidates.length && !blockedMaps.size?digest(candidates):null,candidates};
  };
  if(db.isTransaction)return read(db);
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    return read(tx);
  });
}

export async function recover(db,expected=null) {
  const {links}=JSON.parse(await readFile(new URL('../../../docs/evidence/s3-09-history-8482.json',import.meta.url)));
  assert.equal(digest(links),'60892ac2d23daf807e16ca6a0ab9ebce2cea48e55dcf7c6b22d8646a66bed67c');
  return recoverLinks(db,links,expected);
}

export function groupUpdates(plan) {
  const groups=[];
  for(const [matchId,items] of Map.groupBy(plan,p=>p.matchId)) {
    assert(items.length<=10 && items.every(p=>!p.blocked && p.revision===items[0].revision));
    for(const key of ['slot','account','player']) {
      assert.equal(new Set(items.map(p=>p[key])).size,items.length,'duplicate '+key);
    }
    const changes=items.filter(p=>p.pending);
    if(changes.length)groups.push({matchId,revision:items[0].revision,changes});
  }
  return groups;
}

// Accept the compact audit or an unmodified scan. Never trust player IDs from a file.
export function recoverBatch(db,scan,expected=null) {
  assert(scan.purpose==='review_only' && /^[a-f0-9]{64}$/.test(scan.planDigest));
  assert(Array.isArray(scan.candidates) && scan.candidates.length>0);
  if(expected!==null)assert.equal(expected,scan.planDigest,'unreviewed digest');
  const links=scan.candidates.map(({matchId,slot,account,blocked})=>{
    assert(!blocked && slots.includes(slot) && [matchId,account].every(v=>typeof v==='string' && /^[1-9]\d{0,18}$/.test(v)));
    return {matchId,slots:[{slot,account,sourceSlot:true}]};
  });
  return recoverLinks(db,links,expected,scan.planDigest);
}

async function recoverLinks(db,links,expected,pin=null) {
  const execute=async tx=>{
    await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
    if(expected!==null) {
      await sql`LOCK TABLE player_account_evidence,player_external_accounts,players,provider_ingest_receipts,
        training_dataset_maps IN SHARE MODE`.execute(tx);
      await sql`LOCK TABLE matches,match_players IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
    } else if(!db.isTransaction)await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const plan=await inspect(tx,links),groups=groupUpdates(plan);
    const pending=groups.flatMap(g=>g.changes);
    const before=digest(plan);
    if(pin!==null && pending.length)assert.equal(before,pin,'reviewed scan changed');
    if(expected!==null && pending.length) {
      assert.equal(before,expected,'reviewed plan changed');
      for(const group of groups) {
        for(const p of group.changes) {
          const change=await sql`UPDATE match_players SET player_id=${p.player}
            WHERE match_id=${p.matchId} AND player_slot=${p.slot}
            AND source_account_id=${p.account} AND player_id IS NULL RETURNING match_id`.execute(tx);
          assert.equal(change.rows.length,1);
        }
        const revision=await sql`UPDATE matches SET data_revision=data_revision+1,updated_at=now()
          WHERE id=${group.matchId} AND data_revision=${group.revision} RETURNING id`.execute(tx);
        assert.equal(revision.rows.length,1);
      }
      const after=await inspect(tx,links);
      const revised=new Set(groups.map(g=>g.matchId));
      assert.deepEqual(after,plan.map(p=>({...p,pending:false,
        revision:String(BigInt(p.revision)+(revised.has(p.matchId)?1n:0n))})));
    }
    return {checkedAt:new Date().toISOString(),before,checked:plan.length,pending:pending.length,
      changed:expected===null?0:pending.length,revisedMaps:expected===null?0:groups.length,plan};
  };
  return db.isTransaction?execute(db):db.transaction().setIsolationLevel('serializable').execute(execute);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [, ,mode,arg,approval]=process.argv;
  assert((['scan','check'].includes(mode) && process.argv.length===3) ||
    (mode==='apply' && process.argv.length===4 && /^[0-9a-f]{64}$/.test(arg)) ||
    (mode==='batch-check' && process.argv.length===4) ||
    (mode==='batch-apply' && process.argv.length===5 && /^[0-9a-f]{64}$/.test(approval)));
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const db=createDatabase(url.href);
  try {
    if(mode.startsWith('batch-')) {
      const document=JSON.parse(await readFile(arg,'utf8'));
      console.log(JSON.stringify(await recoverBatch(db,document.scan??document,approval)));
    } else console.log(JSON.stringify(mode==='scan'?await scan(db):await recover(db,arg)));
  }
  finally {await db.destroy();}
}
