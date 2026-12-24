import {test,expect} from 'vitest';
import {createDatabase,sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {readAccountEvidence} from '../src/modules/upcoming/account-evidence.js';

test('archive evidence requires the same source map, slot, account and side, and preserves counts without receipts',async()=>{
 const temp=await testDatabase();
 const url=new URL(temp.url);
 url.searchParams.set('options','-c search_path=test_appearances');
 const archive=createDatabase(url.href);
 try{
  await sql`CREATE SCHEMA test_appearances`.execute(temp.db);
  await sql`CREATE TABLE descriptive_archive_control(singleton boolean,purpose text,revision int)`.execute(archive);
  await sql`INSERT INTO descriptive_archive_control VALUES(true,'descriptive-only',1)`.execute(archive);
  await sql`CREATE TABLE matches(id bigint,is_pro boolean,ingest_state text,started_at timestamptz,
            duration_seconds int,radiant_win boolean)`.execute(archive);
  await sql`CREATE TABLE match_players(match_id bigint,source_account_id bigint,player_slot int)`.execute(archive);
  await sql`CREATE TABLE provider_ingest_receipts(canonical_match_id bigint,provider_match_id text,
            provider text,status text,fetched_at timestamptz,source_payload jsonb)`.execute(archive);
  await sql`INSERT INTO matches SELECT n,n<>6,'accepted',to_timestamp(1600000000),1000,true
            FROM generate_series(1,6) n`.execute(archive);
  await sql`INSERT INTO match_players SELECT id,301,128 FROM matches UNION ALL SELECT id,302,0 FROM matches`.execute(archive);
  await sql`INSERT INTO provider_ingest_receipts
   SELECT id,id::text,'opendota','accepted',CASE WHEN id=5 THEN now()+interval '1 day' ELSE now() END,
    jsonb_build_object('match_id',CASE WHEN id=2 THEN 99 ELSE id END,'start_time',1600000000,'leagueid',7,
      'dire_team_id',88,'dire_team',jsonb_build_object('team_id',88,'name','Synthetic Team'),
      'radiant_team_id',89,'radiant_team',jsonb_build_object('team_id',89,'name','Synthetic Team.Academy'),
      'players',jsonb_build_array(jsonb_build_object('player_slot',CASE WHEN id=3 THEN 129 ELSE 128 END,
        'account_id',CASE WHEN id=4 THEN 303 ELSE 301 END),jsonb_build_object('player_slot',0,'account_id',302)))
   FROM matches`.execute(archive);
  const read=(enabled=true)=>readAccountEvidence(temp.db,archive,['301','302'],'Synthetic Team',async()=>({list:null}),enabled);
  const original=await read(false);
  expect(original.items[0]?.appearances).toBeUndefined();
  const report=await read();
  expect(report.archive).toBe('included');
  expect(report.items[0]).toMatchObject({proMaps:5,teamMaps:null,appearances:[
   {teamId:'88',leagueId:'7',mapId:'1',maps:1,source:'archive',provider:'opendota'}
  ]});
  expect(report.items[1]?.appearances).toBeUndefined();
  await sql`ALTER TABLE provider_ingest_receipts RENAME TO inaccessible_receipts`.execute(archive);
  const degraded=await read();
  expect(degraded.appearancesIncomplete).toBe(true);
  expect(degraded.items).toEqual(original.items);
 }finally{
  await archive.destroy();
  await temp.close();
 }
});
