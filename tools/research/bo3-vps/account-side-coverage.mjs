import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../../packages/db/dist/index.js';

function counters() {
  return {slots:0,noSource:0,gaps:0,rareSlots:0,rareGaps:0,oneSideGaps:0,
    otherSideLinked:0,unknown:0,conflict:0,verified:0};
}

// Count exposure by Steam32, not by player_id: the latter is missing in the very rows under review.
export function summarizeSides(rows,statuses) {
  const groups=Map.groupBy(rows,r=>r.map);
  const totals={maps:groups.size,complete:0,accounts:0,bothSides:0,gapAccounts:0,
    mixedAccounts:0,radiant:counters(),dire:counters()};
  for(const players of groups.values()) {
    assert(players.length===10 && new Set(players.map(p=>p.slot)).size===10,'invalid map slots');
    const accounts=new Set(),owners=new Set();
    for(const {slot,side,account,player} of players) {
      assert(Number.isInteger(slot) && (slot>=0 && slot<=4 || slot>=128 && slot<=132),'invalid slot');
      assert.equal(side,slot<5?'radiant':'dire');
      totals[side].slots++;
      if(account===null)totals[side].noSource++;
      else {
        assert(!accounts.has(account),'duplicate source account');
        accounts.add(account);
      }
      if(player!==null) {
        assert(!owners.has(player),'duplicate player');
        owners.add(player);
      }
    }
    if(owners.size===10)totals.complete++;
  }
  const byAccount=Map.groupBy(rows.filter(r=>r.account!==null),r=>r.account);
  totals.accounts=byAccount.size;
  for(const [account,history] of byAccount) {
    const seen=new Set(history.map(r=>r.side));
    const linked=new Set(history.filter(r=>r.player!==null).map(r=>r.side));
    const gaps=history.filter(r=>r.player===null);
    if(seen.size===2)totals.bothSides++;
    if(gaps.length) {
      totals.gapAccounts++;
      if(linked.size)totals.mixedAccounts++;
    }
    if(history.length<=2)for(const r of history)totals[r.side].rareSlots++;
    for(const {side} of gaps) {
      const row=totals[side],status=statuses.get(account);
      assert(['verified','unknown','conflict'].includes(status),'missing resolution');
      row.gaps++;
      row[status]++;
      if(history.length<=2)row.rareGaps++;
      if(seen.size===1)row.oneSideGaps++;
      if(linked.has(side==='radiant'?'dire':'radiant'))row.otherSideLinked++;
    }
  }
  return totals;
}

export async function auditSides(db) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {rows}=await sql`SELECT m.id::text AS map,p.player_slot AS slot,p.side,
        p.source_account_id::text AS account,p.player_id::text AS player
      FROM matches m LEFT JOIN match_players p ON p.match_id=m.id
      WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.detail_status='complete'`.execute(tx);
    const ids=[...new Set(rows.filter(r=>r.account!==null && r.player===null).map(r=>r.account))];
    const evidence=await readAccountEvidence(tx,ids);
    const statuses=new Map(ids.map(id=>[id,resolveIdentity(evidence,id,null).status]));
    return {checkedAt:new Date().toISOString(),scope:'accepted_complete_pro_maps',rareMaxMaps:2,
      ...summarizeSides(rows,statuses)};
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length,2);
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const db=createDatabase(url.href);
  try {console.log(JSON.stringify(await auditSides(db)));}
  finally {await db.destroy();}
}
