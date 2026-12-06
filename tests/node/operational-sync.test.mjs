import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import {changesFor,readLatestOperationalReceipt,syncTable} from '../../tools/research/sync-operational-copy.mjs';

test('reads the newest numeric receipt across decimal boundaries and returns its exact ID as text',
  {skip:!process.env.OPERATIONS_SYNC_TEST_DATABASE_URL},async()=>{
    const db=new pg.Client({connectionString:process.env.OPERATIONS_SYNC_TEST_DATABASE_URL});
    try {
      await db.connect();
      await db.query('CREATE TEMP TABLE receipts(revision bigint PRIMARY KEY,tables jsonb)');
      const temp={query:statement=>db.query(statement.replace('operations_sync.receipts','pg_temp.receipts'))};
      assert.equal(await readLatestOperationalReceipt(temp),undefined);
      for (const id of ['9','10','99','100','9007199254740993']) {
        await db.query('INSERT INTO pg_temp.receipts VALUES ($1,jsonb_build_object(\'id\',$1::bigint::text))',[id]);
        assert.deepEqual(await readLatestOperationalReceipt(temp),{revision:id,tables:{id}});
      }
    } finally {await db.end();}
});

const one=row=>new Map([['1',row]]);
test('descriptive metadata only advances on a newer source clock',()=>{
  const old={hash:'a',fixed:'identity',updated:'9007199254740992',synced:null};
  const next={...old,hash:'b',updated:'9007199254740993'};
  assert.equal(changesFor('teams',one(next),one(old)).update.length,1);
  assert.equal(changesFor('app_users',one(next),one(old)).update.length,1);
  assert.throws(()=>changesFor('app_users',one({...next,fixed:'different owner role'}),one(old)),/conflicting existing revision/);
  assert.throws(()=>changesFor('teams',one(old),one(next)),/stale metadata/);
  assert.throws(()=>changesFor('teams',one({...next,fixed:'other'}),one(old)),/conflicting existing revision/);
  assert.throws(()=>changesFor('teams',new Map(),one(old)),/source missing/);
});

// Two independent PostgreSQL sessions, each with its own throwaway relations.
// Only the schema qualifier of the production SQL is redirected; all reads, writes and hashes run in PostgreSQL.
test('replays a lineup, preserves a revocation and rolls a mixed batch back on conflict',
  {skip:!process.env.OPERATIONS_SYNC_TEST_DATABASE_URL},async()=>{
    const url=new URL(process.env.OPERATIONS_SYNC_TEST_DATABASE_URL);
    assert(['localhost','127.0.0.1'].includes(url.hostname));
    const clients=[0,1].map(()=>new pg.Client({connectionString:url.href}));
    const [src,dst]=clients;
    const [source,target]=clients.map(c=>({query:(sql,args)=>c.query(sql.replaceAll('public.','pg_temp.'),args)}));
    try {
      for (const c of clients) {
        await c.connect();
        await c.query(`CREATE TEMP TABLE owner_lineup_templates (LIKE public.owner_lineup_templates INCLUDING CONSTRAINTS);
          CREATE TEMP TABLE player_comparison_accounts (LIKE public.player_comparison_accounts INCLUDING CONSTRAINTS);
          CREATE UNIQUE INDEX test_active_link ON player_comparison_accounts(additional_id) WHERE revoked_at IS NULL`);
      }
      const owner='00000000-0000-4000-8000-000000000001';
      const addFive=(rev,lastPlayer)=>src.query(`INSERT INTO pg_temp.owner_lineup_templates
        (id,team_id,revision,owner_user_id,owner_login,request_id,lineup,request,confirmed_at)
        VALUES ($1::integer,'9007199254740993',$1::integer,$2,'test',gen_random_uuid(),$3,'{}','2026-12-03T22:42:38.795285Z')`,
        [String(rev),owner,JSON.stringify([1,2,3,4,lastPlayer].map((id,i)=>({rolePos:i+1,playerId:String(id)})))]);
      const addLink=id=>src.query(`INSERT INTO pg_temp.player_comparison_accounts
        (id,primary_id,additional_id,owner_id,source_url,confirmed_at) VALUES($1,1,2,$2,'https://example.test','2026-12-01')`,[id,owner]);
      await addFive(1,5);
      let r=await syncTable(source,target,'owner_lineup_templates');
      assert.equal(r.inserted,1);
      await addFive(2,6);
      r=await syncTable(source,target,'owner_lineup_templates',r.summary);
      assert.equal(r.inserted,1);
      const versions=await dst.query("SELECT lineup#>>'{4,playerId}' AS player FROM pg_temp.owner_lineup_templates ORDER BY revision");
      assert.deepEqual(versions.rows.map(v=>v.player),['5','6']);
      r=await syncTable(source,target,'owner_lineup_templates',r.summary);
      assert.equal(r.inserted+r.updated,0);
      await addLink(1);
      let links=await syncTable(source,target,'player_comparison_accounts');
      await src.query("UPDATE pg_temp.player_comparison_accounts SET revoked_at='2026-12-02T00:00:00.123456Z'");
      await addLink(2);
      links=await syncTable(source,target,'player_comparison_accounts',links.summary);
      assert.deepEqual([links.updated,links.inserted],[1,1]);
      await src.query('DELETE FROM pg_temp.player_comparison_accounts WHERE id=2');
      await src.query('UPDATE pg_temp.player_comparison_accounts SET revoked_at=NULL');
      await addFive(3,7);
      await dst.query('BEGIN');
      assert.equal((await syncTable(source,target,'owner_lineup_templates')).inserted,1);
      await assert.rejects(syncTable(source,target,'player_comparison_accounts'),/stale or conflicting revocation/);
      await dst.query('ROLLBACK');
      assert.equal((await dst.query('TABLE pg_temp.owner_lineup_templates')).rowCount,2);
      await src.query("UPDATE pg_temp.owner_lineup_templates SET owner_login='altered' WHERE id=1");
      await assert.rejects(syncTable(source,target,'owner_lineup_templates'),/conflicting existing revision/);
      await dst.query("UPDATE pg_temp.owner_lineup_templates SET owner_login='changed target'");
      await assert.rejects(syncTable(source,target,'owner_lineup_templates',r.summary),/destination diverged/);
    } finally { await Promise.allSettled(clients.map(c=>c.end())); }
});
