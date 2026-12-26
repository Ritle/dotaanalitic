import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {beforeAll,afterAll,beforeEach,expect,test} from 'vitest';
import {createDatabase,sql,type Db} from '@dota/db';
import {readSharedAccountRoles} from '../src/modules/upcoming/account-role-shared';
import {refreshAccountRoles,sharedRoleSource} from '../../../tools/preparation/vps/account-roles.mjs';
import type {RoleMap} from '../src/modules/upcoming/account-role-contract';
import type {AccountFive} from '../src/modules/upcoming/account-five-contract';
let db:Db,admin:Db;
const name='prep_trial_'+randomBytes(8).toString('hex'),ids=['100','101','102','103','104'];
const current={revision:7,players:ids.map(accountId=>({accountId}))} as AccountFive;
const root=new URL('../../../',import.meta.url);
beforeAll(async()=>{
 admin=createDatabase(process.env.DATABASE_URL!);await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
 const url=new URL(process.env.DATABASE_URL!);url.pathname='/'+name;db=createDatabase(url.href);
 await sql.raw(`CREATE SCHEMA preparation_authority;
 CREATE TABLE preparation_authority.demands(stage bigint,provider_team_id bigint,accounts jsonb);
 CREATE VIEW preparation_authority.current_history_demands AS SELECT * FROM preparation_authority.demands;
 CREATE TABLE preparation_authority.account_five_selections(tournament_id bigint,provider_team_id bigint,revision int,selection jsonb);
 CREATE TABLE descriptive_archive_control(singleton boolean,purpose text,revision int);
 INSERT INTO descriptive_archive_control VALUES(true,'descriptive-only',1);
 CREATE TABLE matches(id bigint PRIMARY KEY,started_at timestamptz,duration_seconds int,is_pro boolean,ingest_state text,radiant_win boolean);
 CREATE TABLE match_players(match_id bigint,source_account_id bigint,hero_id int,player_slot int);
 CREATE TABLE preparation_role_editions(id bigint,league text,fetched_at timestamptz);
 INSERT INTO matches SELECT n,date_trunc('second',now())-interval '1 day'+n*interval '1 second',3000,true,'accepted',false FROM generate_series(1,3) n;
 INSERT INTO match_players SELECT n,100+i,i+1,CASE WHEN i<5 THEN i ELSE i+123 END FROM generate_series(1,3) n,generate_series(0,9) i;
 INSERT INTO preparation_role_editions SELECT n,'20277',now()-interval '1 hour' FROM generate_series(1,3) n;`).execute(db);
 await sql.raw(await readFile(new URL('packages/db/migrations/118_account_role_jobs.sql',root),'utf8')).execute(db);
 const quota=(await readFile(new URL('packages/db/migrations/035_role_profile_hints.sql',root),'utf8')).split('CREATE TABLE role_profile_stratz_quota')[1];
 await sql.raw('CREATE TABLE role_profile_stratz_quota'+quota).execute(db);
});
afterAll(async()=>{await db?.destroy();if(admin){await sql`DROP DATABASE ${sql.id(name)} WITH(FORCE)`.execute(admin);await admin.destroy();}});
beforeEach(async()=>{
 await sql.raw('TRUNCATE preparation_authority.account_role_jobs,preparation_authority.demands,preparation_authority.account_five_selections,role_profile_stratz_quota').execute(db);
 for(const stage of [1,2]){
  await sql`INSERT INTO preparation_authority.demands VALUES(${stage},10,${JSON.stringify(ids)}::jsonb)`.execute(db);
  await sql`INSERT INTO preparation_authority.account_five_selections VALUES(${stage},10,1,'{}')`.execute(db);
 }
});
const source=(hook?:()=>Promise<void>)=>({read:async(maps:RoleMap[])=>{
 await hook?.();return {rows:maps.map(map=>({map,fetchedAt:new Date().toISOString(),sha256:'a'.repeat(64),
 roles:map.players.map(p=>({accountId:p.accountId,rolePos:p.slot<128?p.slot+1:p.slot-127}))})),reason:null};
}});
test('one shared result for two stages, fresh reads by both PCs make no additional request',async()=>{
 let calls=0;expect(await refreshAccountRoles(db,db,source(async()=>{calls++;}))).toMatchObject({status:'completed',result:'ready',maps:3});
 expect(await refreshAccountRoles(db,db,source(async()=>{calls++;}))).toEqual({status:'idle'});
 const first=await readSharedAccountRoles(db,current),second=await readSharedAccountRoles(db,{...current,revision:8,players:[...current.players].reverse()});
 expect(first).toMatchObject({status:'ready',revision:7,source:'stratz_map_position'});
 expect(second?.players.map(p=>p.accountId)).toEqual([...ids].reverse());expect(second?.revision).toBe(8);expect(calls).toBe(1);
 expect((await sql`SELECT count(*)::int n FROM preparation_authority.account_five_selections`.execute(db)).rows[0]).toEqual({n:2});
});
test('concurrent workers do not request the same five twice',async()=>{
 let release!:()=>void,started!:()=>void;const entered=new Promise<void>(r=>{started=r;}),gate=new Promise<void>(r=>{release=r;});
 const first=refreshAccountRoles(db,db,source(async()=>{started();await gate;}));await entered;
 expect(await refreshAccountRoles(db,db,source())).toEqual({status:'idle'});release();expect(await first).toMatchObject({status:'completed'});
});
test('manual roles saved during HTTP discard the automatic report',async()=>{
 expect(await refreshAccountRoles(db,db,source(async()=>{
  await sql`UPDATE preparation_authority.account_five_selections SET selection='{"roles":[1,2,3,4,5]}'`.execute(db);
 }))).toEqual({status:'superseded'});
 expect(await readSharedAccountRoles(db,current)).toMatchObject({status:'unavailable',reason:'shared_pending'});
 expect(await refreshAccountRoles(db,db,source())).toEqual({status:'idle'});
});
test('removed subscription and expired lease cannot publish',async()=>{
 expect(await refreshAccountRoles(db,db,source(async()=>{await sql`DELETE FROM preparation_authority.demands`.execute(db);}))).toEqual({status:'superseded'});
 await sql`INSERT INTO preparation_authority.demands VALUES(1,10,${JSON.stringify(ids)}::jsonb)`.execute(db);
 await sql`UPDATE preparation_authority.account_role_jobs SET next_at='-infinity'`.execute(db);
 expect(await refreshAccountRoles(db,db,source(async()=>{await sql`UPDATE preparation_authority.account_role_jobs SET lease_until=now()-interval '1 second'`.execute(db);}))).toEqual({status:'superseded'});
});
test('stale or different-five cache never triggers local provider fallback',async()=>{
 await refreshAccountRoles(db,db,source());
 expect(await readSharedAccountRoles(db,{...current,players:[...current.players.slice(1),{accountId:'999'}] as AccountFive['players']})).toMatchObject({reason:'shared_pending'});
 await sql`UPDATE preparation_authority.account_role_jobs SET checked_at=now()-interval '2 hours',expires_at=now()-interval '1 hour'`.execute(db);
 expect(await readSharedAccountRoles(db,current)).toMatchObject({reason:'shared_stale'});
});
test('provider failures have bounded retry; disabled source leaves database alone',async()=>{
 expect(await refreshAccountRoles(db,db,null)).toEqual({status:'disabled'});
 expect((await sql`SELECT count(*)::int n FROM preparation_authority.account_role_jobs`.execute(db)).rows[0]).toEqual({n:0});
 const failing={read:async()=>({rows:[],reason:'source_rate_limited'})};
 expect(await refreshAccountRoles(db,db,failing)).toMatchObject({status:'completed',reason:'source_rate_limited'});
 expect(await refreshAccountRoles(db,db,failing)).toEqual({status:'idle'});
 expect(await readSharedAccountRoles(db,current)).toMatchObject({status:'unavailable',reason:'source_rate_limited'});
});
test('quota and Retry-After survive a new source instance',async()=>{
 let calls=0;const fetcher=async()=>{calls++;return new Response('',{status:429,headers:{'retry-after':'120'}});};
 const map={id:'1',leagueId:'2',startedAt:new Date().toISOString(),players:[]};
 expect(await sharedRoleSource(db,'synthetic-token',fetcher).read([map])).toMatchObject({reason:'source_rate_limited'});
 expect(await sharedRoleSource(db,'synthetic-token',fetcher).read([map])).toMatchObject({reason:'source_rate_limited'});
 expect(calls).toBe(1);
 expect((await sql`SELECT requests_used FROM role_profile_stratz_quota`.execute(db)).rows[0]).toEqual({requests_used:1});
});
