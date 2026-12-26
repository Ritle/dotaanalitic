import {randomBytes} from 'node:crypto';
import {beforeAll,afterAll,expect,test} from 'vitest';
import {createDatabase,sql,type Db} from '@dota/db';
import {readAccountRoleMaps,AccountRoleService} from '../src/modules/upcoming/account-role-service';
import {readConfig} from '../src/config';
let db:Db,admin:Db;
const name='prep_trial_'+randomBytes(8).toString('hex'),at='2026-12-26T00:00:00.000Z',ids=['100','101','102','103','104'];
beforeAll(async()=>{
 admin=createDatabase(process.env.DATABASE_URL!);await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
 const url=new URL(process.env.DATABASE_URL!);url.pathname='/'+name;db=createDatabase(url.href);
 await sql.raw(`CREATE TABLE descriptive_archive_control(singleton boolean,purpose text,revision int);
 INSERT INTO descriptive_archive_control VALUES(true,'descriptive-only',1);
 CREATE TABLE provider_ingest_receipts(canonical_match_id bigint,status text,fetched_at timestamptz,source_payload jsonb);
 CREATE TABLE descriptive_valve_receipts(match_id bigint,status text,fetched_at timestamptz,raw_body text,payload_sha256 text);
 CREATE TABLE matches(id bigint PRIMARY KEY,started_at timestamptz,duration_seconds int,is_pro boolean,ingest_state text,radiant_win boolean);
 CREATE TABLE match_players(match_id bigint,source_account_id bigint,hero_id int,player_slot int);
 INSERT INTO matches SELECT n,'2026-12-25T12:00:00Z',3000,true,'accepted',false FROM generate_series(1,8) n;
 INSERT INTO provider_ingest_receipts SELECT n,'accepted','2026-12-25T13:00:00Z','{"leagueid":20277}'::jsonb FROM generate_series(1,8) n;
 INSERT INTO match_players SELECT n,100+i,i+1,CASE WHEN i<5 THEN i ELSE i+123 END FROM generate_series(1,8) n,generate_series(0,9) i;
 UPDATE matches SET is_pro=false WHERE id=2;
 UPDATE matches SET ingest_state='conflict' WHERE id=3;
 UPDATE matches SET started_at='2026-12-25T23:10:00Z' WHERE id=4;
 UPDATE match_players SET player_slot=5 WHERE match_id=5 AND player_slot=4;
 UPDATE matches SET started_at='2026-10-25T12:00:00Z' WHERE id=6;
 UPDATE matches SET started_at='2026-12-26T00:00:00Z' WHERE id=7;
 UPDATE match_players SET source_account_id=101 WHERE match_id=8 AND player_slot=0;`).execute(db);
});
afterAll(async()=>{await db?.destroy();if(admin){await sql`DROP DATABASE ${sql.id(name)} WITH(FORCE)`.execute(admin);await admin.destroy();}});
test('only completed verified maps in window, original league ID, all ten slots',async()=>{
 const rows=await readAccountRoleMaps(db,ids,at);
 expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({id:'1',leagueId:'20277',players:expect.arrayContaining([{accountId:'100',heroId:1,slot:0},{accountId:'109',heroId:10,slot:132}])});
 expect((await sql`SELECT count(*)::int count FROM matches`.execute(db)).rows).toEqual([{count:8}]);
});
test('disabled provider does not touch quota or request data',async()=>{
 const service=new AccountRoleService(db,readConfig({DATABASE_URL:process.env.DATABASE_URL,ROLE_PROFILES_ENABLED:'false'}),async()=>{throw Error('must_not_fetch');});
 const current={revision:1,players:ids.map(accountId=>({accountId}))} as Parameters<AccountRoleService['report']>[0];
 expect(await service.report(current,db)).toMatchObject({status:'unavailable',reason:'source_disabled'});
});
test('Valve receipt supplies league; conflicting or future source cannot choose an edition',async()=>{
 const body=JSON.stringify({tourney:{league_id:20277}});
 await sql`DELETE FROM provider_ingest_receipts WHERE canonical_match_id=1`.execute(db);
 await sql`INSERT INTO descriptive_valve_receipts VALUES(1,'accepted','2026-12-25T13:00:00Z',${body},encode(sha256(convert_to(${body},'UTF8')),'hex'))`.execute(db);
 expect((await readAccountRoleMaps(db,ids,at))[0]?.leagueId).toBe('20277');
 await sql`INSERT INTO provider_ingest_receipts VALUES(1,'accepted','2026-12-25T13:00:00Z','{"leagueid":999}')`.execute(db);
 expect(await readAccountRoleMaps(db,ids,at)).toEqual([]);
 await sql`DELETE FROM provider_ingest_receipts WHERE canonical_match_id=1`.execute(db);
 await sql`UPDATE descriptive_valve_receipts SET fetched_at='2026-12-27T00:00:00Z'`.execute(db);
 expect(await readAccountRoleMaps(db,ids,at)).toEqual([]);
});
