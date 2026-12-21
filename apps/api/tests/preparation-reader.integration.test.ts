import {test,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createDatabase,sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {capturePreparationMigration,preparationMigrationAccess} from '../src/modules/upcoming/preparation-migration';

test('dedicated reader uses explicit SET ROLE, grants only required columns and is repeatable without extending copier rights',async()=>{
 const temp=await testDatabase(),db=temp.db,operator='prep_operator_'+randomUUID().replaceAll('-',''),owner=randomUUID();
 const group='dota_preparation_reader',url=new URL(temp.url),database=url.pathname.slice(1);
 const bin=process.env.PG_BIN||fileURLToPath(new URL('../../../../dotaanalitic/.tools/pgsql/bin/',import.meta.url));
 const install=await readFile(new URL('../../../tools/preparation/install-reader.sql',import.meta.url),'utf8');
 const execute=(expected=database,actor=operator)=>spawnSync(join(bin,process.platform==='win32'?'psql.exe':'psql'),
  ['-X','--no-password','-h',url.hostname,'-p',url.port,'-U',decodeURIComponent(url.username),'-d',database,
   '-v','ON_ERROR_STOP=1','-v','expected_database='+expected,'-v','operator_role='+actor],
  {input:install,encoding:'utf8',windowsHide:true,timeout:15000,
   env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^PG/i.test(k))),PGPASSWORD:decodeURIComponent(url.password),PGSSLMODE:'disable'}});
 let createdOperator=false,groupOwned=false;
 try{
  expect((await sql`SELECT 1 FROM pg_roles WHERE rolname=${group}`.execute(db)).rows).toHaveLength(0);
  await sql`CREATE ROLE ${sql.id(operator)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`.execute(db);createdOperator=true;
  await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-reader',repeat('x',40))`.execute(db);
  expect(execute('wrong_database').status).not.toBe(0);
  expect(execute(database,'dota_operations_sync').status).not.toBe(0);
  expect((await sql`SELECT 1 FROM pg_roles WHERE rolname=${group}`.execute(db)).rows).toHaveLength(0);
  const first=execute();groupOwned=true;expect(first.status,first.stderr).toBe(0);
  const second=execute();expect(second.status,second.stderr).toBe(0);
  const membership=(await sql<{inherit_option:boolean;set_option:boolean;admin_option:boolean}>`SELECT inherit_option,set_option,admin_option
   FROM pg_auth_members WHERE roleid=${group}::regrole AND member=${operator}::regrole`.execute(db)).rows;
  expect(membership).toEqual([{inherit_option:false,set_option:true,admin_option:false}]);
  const operatorUrl=new URL(temp.url);operatorUrl.username=operator;operatorUrl.password='';
  const limited=createDatabase(operatorUrl.href);
  try{
   await expect(sql`SELECT id FROM app_users`.execute(limited)).rejects.toMatchObject({code:'42501'});
   await limited.connection().execute(async connection=>{
    await sql`SET ROLE dota_preparation_reader`.execute(connection);
    expect((await sql`SELECT * FROM preparation_authority.pc1_general_templates`.execute(connection)).rows).toEqual([]);
    await expect(sql`SELECT body FROM preparation_authority.pc1_owner_history`.execute(connection)).rejects.toMatchObject({code:'42501'});
    try{
     expect(await preparationMigrationAccess(connection)).toMatchObject({readable:true,missing:[]});
     expect(await capturePreparationMigration(connection,owner)).toMatchObject({ownerId:owner,items:[],schema:'installed'});
     for(const query of [sql`SELECT password_hash FROM app_users`,sql`SELECT * FROM auth_sessions`,sql`SELECT id FROM matches`,
      sql`UPDATE app_users SET is_active=false`,sql`DELETE FROM owner_lineup_templates`,sql`CREATE TABLE public.preparation_reader_forbidden(id int)`])
      await expect(query.execute(connection)).rejects.toMatchObject({code:'42501'});
     expect((await sql`SELECT current_user AS role`.execute(connection)).rows[0]).toEqual({role:group});
    }finally{await sql`RESET ROLE`.execute(connection);}
   });
  }finally{await limited.destroy();}
  // An unsafe pre-existing role is rejected rather than silently repaired.
  await sql`GRANT UPDATE ON public.teams TO dota_preparation_reader`.execute(db);
  expect(execute().stderr).toContain('preparation_reader_existing_role_unsafe');
  await sql`REVOKE UPDATE ON public.teams FROM dota_preparation_reader`.execute(db);
  await sql`GRANT SELECT ON public.auth_sessions TO dota_preparation_reader`.execute(db);
  expect(execute().stderr).toContain('preparation_reader_existing_role_unsafe');
  await sql`REVOKE SELECT ON public.auth_sessions FROM dota_preparation_reader`.execute(db);
  expect((await sql`SELECT is_active FROM app_users WHERE id=${owner}`.execute(db)).rows[0]).toEqual({is_active:true});
 }finally{
  if(groupOwned){await sql`DROP OWNED BY dota_preparation_reader`.execute(db);await sql`DROP ROLE dota_preparation_reader`.execute(db);}
  if(createdOperator){await sql`DROP OWNED BY ${sql.id(operator)}`.execute(db);await sql`DROP ROLE ${sql.id(operator)}`.execute(db);}
  await temp.close();
 }
},90000);
