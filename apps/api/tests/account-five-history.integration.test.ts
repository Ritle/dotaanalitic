import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {beforeAll,afterAll,expect,test} from 'vitest';
import {createDatabase,sql,type Db} from '@dota/db';
import {readFiveArchive,readFiveParticipation} from '../src/modules/upcoming/account-five-history';
let db:Db,admin:Db;
const name='prep_trial_'+randomBytes(8).toString('hex'),at='2026-12-26T00:00:00.000Z',accounts=['100','101','102','103','104'];
beforeAll(async()=>{
 admin=createDatabase(process.env.DATABASE_URL!);await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
 const url=new URL(process.env.DATABASE_URL!);url.pathname='/'+name;db=createDatabase(url.href);
 await sql.raw(`CREATE TABLE descriptive_archive_control(singleton boolean,purpose text,revision int);
 INSERT INTO descriptive_archive_control VALUES(true,'descriptive-only',1);
 CREATE TABLE matches(id bigint PRIMARY KEY,started_at timestamptz,duration_seconds int,is_pro boolean,ingest_state text,radiant_win boolean);
 CREATE TABLE match_players(match_id bigint,source_account_id bigint,hero_id int,player_slot int);
 INSERT INTO matches SELECT n,'2026-12-25T12:00:00Z',3000,true,'accepted',false FROM generate_series(1,7) n;
 INSERT INTO match_players SELECT n,100+i,i+1,CASE WHEN i<5 THEN i ELSE i+123 END FROM generate_series(1,7) n,generate_series(0,9) i;
 UPDATE matches SET is_pro=false WHERE id=2;
 UPDATE matches SET ingest_state='conflict' WHERE id=3;
 UPDATE matches SET started_at='2026-12-25T23:10:00Z' WHERE id=4;
 UPDATE match_players SET player_slot=5 WHERE match_id=5 AND player_slot=4;
 UPDATE matches SET started_at='2026-11-25T12:00:00Z' WHERE id=6;
 UPDATE match_players SET source_account_id=999 WHERE match_id=7 AND player_slot=4;`).execute(db);
});
afterAll(async()=>{await db?.destroy();if(admin){await sql`DROP DATABASE ${sql.id(name)} WITH(FORCE)`.execute(admin);await admin.destroy();}});
test('archive distinguishes exact five, individual histories and known map intersection',async()=>{
 expect(await readFiveArchive(db,accounts,['1','2','7'],at)).toEqual({status:'ready',exactFiveMaps:1,knownMapsImported:1,
  players:accounts.map(accountId=>({accountId,maps:accountId==='104'?1:2}))});
 expect((await readFiveArchive(db,accounts,null,at)).knownMapsImported).toBeNull();
});
test('classification projection is read-only, scoped and excludes stale/future cache',async()=>{
 await sql.raw(`CREATE SCHEMA tournament_maps;CREATE TABLE tournament_maps.directory(checked timestamptz,entries jsonb);
 INSERT INTO tournament_maps.directory VALUES(now(),'[{"leagueid":"2","tier":"excluded","secret":"hidden"}]');
 DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='dota_operations_sync') THEN CREATE ROLE dota_operations_sync; END IF; END $$;
 GRANT USAGE ON SCHEMA tournament_maps TO dota_operations_sync;`).execute(db);
 const script=(await readFile(new URL('../../../tools/preparation/vps/tournament-maps/classifications.sql',import.meta.url),'utf8')).replace('\\set ON_ERROR_STOP on','');
 await sql.raw(script).execute(db);await sql.raw(script).execute(db);
 expect((await sql`SELECT * FROM tournament_maps.league_classifications`.execute(db)).rows).toMatchObject([{league_id:'2',tier:'excluded'}]);
 const rights=(await sql<{read:boolean;write:boolean;base:boolean}>`SELECT has_table_privilege('dota_operations_sync','tournament_maps.league_classifications','SELECT') read,
 has_table_privilege('dota_operations_sync','tournament_maps.league_classifications','INSERT,UPDATE,DELETE,TRUNCATE') write,
 has_table_privilege('dota_operations_sync','tournament_maps.directory','SELECT') base`.execute(db)).rows[0];
 expect(rights).toEqual({read:true,write:false,base:false});
 await sql`UPDATE tournament_maps.directory SET checked=now()-interval '25 hours'`.execute(db);
 expect((await sql`SELECT * FROM tournament_maps.league_classifications`.execute(db)).rows).toEqual([]);
 await sql`UPDATE tournament_maps.directory SET checked=now()+interval '1 hour'`.execute(db);
 expect((await sql`SELECT * FROM tournament_maps.league_classifications`.execute(db)).rows).toEqual([]);
});
test('failed archive is unavailable instead of five zero counts',async()=>{
 await sql`UPDATE descriptive_archive_control SET revision=99`.execute(db);
 expect(await readFiveArchive(db,accounts,[],at)).toMatchObject({status:'unavailable',exactFiveMaps:null,players:accounts.map(accountId=>({accountId,maps:null}))});
});

test('cached numeric participation and league status stay separate from pro admission',async()=>{
 await sql.raw(`CREATE TABLE tournament_maps.available(stage text,body text,digest text,league_id text,checked timestamptz);
 CREATE VIEW tournament_maps.recent_leagues AS SELECT body,digest,league_id,checked FROM tournament_maps.available WHERE false;`).execute(db);
 expect((await readFiveParticipation(db,accounts,at)).participation).toMatchObject({status:'unavailable',maps:null});
 const body=JSON.stringify({tournamentId:'1',leagueId:'2',leagueName:'Synthetic',checkedAt:at,grid:{fetchedAt:at,payloadSha256:'a'.repeat(64)},maps:[{
  status:'ready',mapId:'99',startedAt:'2026-12-25T01:00:00.000Z',source:{provider:'valve',scope:'roster_review_only',leagueId:'2',seriesId:'8',fixtureId:'9',fetchedAt:at,payloadSha256:'b'.repeat(64)},
  sides:['radiant','dire'].map((side,i)=>({side,externalTeamId:String(71+i),name:'Synthetic',players:Array.from({length:5},(_,k)=>({accountId:String(100+5*i+k),heroId:String(1+5*i+k),name:null,persona:null}))}))}]});
 await sql`INSERT INTO tournament_maps.available VALUES('1',${body},encode(sha256(convert_to(${body},'UTF8')),'hex'),'2',${at}::timestamptz)`.execute(db);
 const unknown=await readFiveParticipation(db,accounts,at);
 expect(unknown.participation).toMatchObject({status:'ready',maps:1,leagues:[{id:'2',tier:null,checkedAt:null}]});
 await sql`UPDATE tournament_maps.directory SET checked=now()`.execute(db);
 expect((await readFiveParticipation(db,accounts,at)).participation).toMatchObject({maps:1,leagues:[{id:'2',tier:'excluded'}]});
 expect((await sql`SELECT * FROM matches WHERE id=99`.execute(db)).rows).toEqual([]);
});
