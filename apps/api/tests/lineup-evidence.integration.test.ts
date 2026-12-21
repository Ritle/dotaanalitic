import {randomUUID} from 'node:crypto';
import {test,expect} from 'vitest';
import {IdentityRepository,sql} from '@dota/db';
import {collectRosterEvidence,syncRosterEvidence} from '../src/modules/lineup-sync/evidence';
import {version} from '../src/modules/lineup-sync/snapshot';
import {testDatabase} from '../../../tests/helpers/postgres';

test('a saved registration without roles exports its proof history on an identity-only update',async()=>{
  const temp=await testDatabase(),db=temp.db;
  try {
    const owner=randomUUID(),team=1;
    await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic',repeat('x',40))`.execute(db);
    await sql`INSERT INTO teams(id,name) VALUES(${team},'Synthetic')`.execute(db);
    await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(7,'same',101),(8,'same',102)`.execute(db);
    // Historical binding with no global provider link and no role template.
    await sql`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,team_id,revision,request,binding)
      VALUES(${owner},${randomUUID()},10,${team},1,'{}','{"players":[{"playerId":"7","accountId":"101"}]}')`.execute(db);
    const repo=new IdentityRepository(db);
    const proof={playerId:'7',provider:'opendota' as const,externalAccountId:'101',status:'verified' as const,
      knownAt:null,eventAt:null,fetchedAt:'2026-01-01T10:00:00.000Z',source:'synthetic',evidenceRef:'synthetic'};
    await repo.appendAccountEvidence(proof);
    await repo.appendAccountEvidence({...proof,playerId:'8',externalAccountId:'102'});
    const stamp=await version(db);
    await repo.appendAccountEvidence({...proof,status:'rejected',fetchedAt:'2026-01-02T10:00:00.000Z'});
    expect(await version(db)).not.toBe(stamp);
    const rows=await collectRosterEvidence(db);
    expect(rows.map(r=>JSON.parse(r.body))).toEqual([proof,{...proof,status:'rejected',fetchedAt:'2026-01-02T10:00:00.000Z'}]);
  }finally{await temp.close();}
},90000);

test('deliver an account with more than 256 proofs atomically, recording receipts after commit',async()=>{
  const temp=await testDatabase(),db=temp.db;
  try {
    const owner=randomUUID();
    await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic',repeat('x',40))`.execute(db);
    await sql`INSERT INTO teams(id,name) VALUES(1,'Synthetic')`.execute(db);
    await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(7,'synthetic',101)`.execute(db);
    await sql`INSERT INTO expected_roster_catalogue_bindings(owner_user_id,request_id,provider_team_id,team_id,revision,request,binding)
      VALUES(${owner},${randomUUID()},10,1,1,'{}','{"players":[{"playerId":"7"}]}')`.execute(db);
    await sql`INSERT INTO player_account_evidence(player_id,provider,external_account_id,link_status,fetched_at,source,evidence_ref,evidence_sha256)
      SELECT 7,'opendota','101','verified','2026-01-01'::timestamptz+i*interval '1 second','synthetic','test',
      encode(sha256(convert_to(i::text,'UTF8')),'hex') FROM generate_series(1,257) i`.execute(db);
    // Instrument the transport boundary; the real receiver is also exercised on a restored VPS database.
    await sql`CREATE SCHEMA operations_sync`.execute(db);
    await sql`CREATE TABLE deliveries(k text PRIMARY KEY,writer xid8,seen boolean DEFAULT false)`.execute(db);
    await sql`CREATE FUNCTION operations_sync.missing_roster_evidence(keys text[]) RETURNS SETOF text LANGUAGE sql
      AS $$ SELECT k FROM unnest(keys) k EXCEPT SELECT k FROM deliveries WHERE seen $$`.execute(db);
    await sql`CREATE FUNCTION operations_sync.receive_roster_evidence(batch jsonb) RETURNS void LANGUAGE plpgsql
      AS $$ BEGIN IF jsonb_array_length(batch)>256 THEN RAISE EXCEPTION 'batch overflow'; END IF;
        INSERT INTO deliveries(k,writer) SELECT item->>'digest',pg_current_xact_id() FROM jsonb_array_elements(batch) item;
      END $$`.execute(db);
    await sql`CREATE FUNCTION operations_sync.observe_roster_evidence(keys text[]) RETURNS void LANGUAGE sql
      AS $$ UPDATE deliveries SET seen=true WHERE k=ANY(keys) AND writer<>pg_current_xact_id() $$`.execute(db);
    expect(await syncRosterEvidence(db,db)).toEqual({checked:257,delivered:257});
    expect((await sql`SELECT count(DISTINCT writer)::int AS tx FROM deliveries`.execute(db)).rows).toEqual([{tx:1}]);
    expect(await syncRosterEvidence(db,db)).toEqual({checked:257,delivered:0});
  }finally{await temp.close();}
},90000);
