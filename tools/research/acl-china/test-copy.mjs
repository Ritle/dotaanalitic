import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import pg from 'pg';
import {postgresEnvironment,sourceConnection} from '../../../scripts/lib/local-restore-drill.mjs';
import {runImport} from './import.mjs';

const root=process.cwd();
const backup=join(root,'.tools/backups/restore-9a95c24eea249f865a726770/database.dump');
const fileHash=createHash('sha256');
for await(const chunk of createReadStream(backup))fileHash.update(chunk);
const backupSha256=fileHash.digest('hex');
assert.equal(backupSha256,'d90eddd3734c0499d2ae862d8d05115ff216d3fe4898fdec0503683aa03641f6');
const adminURL=new URL('postgresql://series_test@127.0.0.1:55439/postgres');
const name='dota_analytics';
const target=new URL(adminURL);target.pathname='/'+name;
const exec=promisify(execFile),admin=new pg.Client({connectionString:adminURL.href,connectionTimeoutMillis:5000});
let oid;
await admin.connect();
try{
  const {rows:[server]}=await admin.query("SELECT inet_server_port() AS port,current_setting('data_directory') AS path");
  assert.equal(server.port,55439);
  assert.equal(resolve(server.path),join(root,'.tools','pg-acl-series-20261206'));
  await admin.query('CREATE DATABASE '+name+' TEMPLATE template0');
  const getOID=async()=>(await admin.query('SELECT oid::text FROM pg_database WHERE datname=$1',[name])).rows[0]?.oid;
  oid=await getOID();assert(oid);
  await exec(resolve('.tools/pgsql/bin/pg_restore.exe'),['--host=127.0.0.1','--port=55439','--username='+adminURL.username,
    '--dbname='+name,'--no-password','--exit-on-error','--single-transaction','--no-owner','--no-acl',backup],
  {env:postgresEnvironment(sourceConnection(adminURL.href)),timeout:180000,windowsHide:true});
  assert.equal(oid,await getOID());

  const c=new pg.Client({connectionString:target.href});
  await c.connect();
  try{
    assert.equal((await runImport(target.href,'check')).missingMaps,36);
    console.log('Baseline confirmed');
    const before=(await c.query('SELECT count(*)::int AS n FROM matches')).rows[0].n;
    await c.query('UPDATE matches SET data_revision=data_revision+1 WHERE id=8793172904');
    await assert.rejects(runImport(target.href,'apply'),/ACL_PREVIEW_CHANGED/);
    await c.query('UPDATE matches SET data_revision=data_revision-1 WHERE id=8793172904');
    const originalKills=(await c.query('SELECT kills FROM match_players WHERE match_id=8793172904 AND player_slot=0')).rows[0].kills;
    await c.query('UPDATE match_players SET kills=coalesce(kills,0)+1 WHERE match_id=8793172904 AND player_slot=0');
    await assert.rejects(runImport(target.href,'apply'),/ACL_EXISTING_MAP_CHANGED/);
    await c.query('UPDATE match_players SET kills=$1 WHERE match_id=8793172904 AND player_slot=0', [originalKills]);
    await c.query(`CREATE FUNCTION reject_acl_test() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      IF NEW.adapter_version='acl-reviewed-series-proof-v1' THEN RAISE EXCEPTION 'injected_stop'; END IF; RETURN NEW; END$$`);
    await c.query('CREATE TRIGGER reject_acl_test BEFORE INSERT ON match_field_observations FOR EACH ROW EXECUTE FUNCTION reject_acl_test()');
    await assert.rejects(runImport(target.href,'apply'),/injected_stop/);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM matches')).rows[0].n,before);
    await c.query('DROP TRIGGER reject_acl_test ON match_field_observations');
    assert.equal((await runImport(target.href,'check')).status,'ready_to_import');
    const applied=await runImport(target.href,'apply');
    assert.equal(applied.status,'applied');
    assert.equal((await c.query('SELECT count(*)::int AS n FROM matches')).rows[0].n,before+36);
    const repeat=await runImport(target.href,'apply');
    assert.equal(repeat.status,'already_verified');
    const side=await c.query(`SELECT m.dire_team_id, o.value->>'direTeamId' AS reviewed
      FROM matches m JOIN match_field_observations o ON o.match_id=m.id
      JOIN teams t ON t.id::text=o.value->>'direTeamId' AND t.opendota_team_id=9894442
      WHERE m.id=8794593044 AND o.field_name='context.teams' AND o.provider='dotascore'
      AND o.review_state='accepted' AND o.earliest_stage='post_match' AND o.known_at IS NULL`);
    assert.equal(side.rowCount,1);
    assert.equal(side.rows[0].dire_team_id,null);
    assert.equal((await runImport(target.href,'check')).status,'already_verified');
    console.log(JSON.stringify({applied,repeat,driftRejected:true,rollbackVerified:true}));
  }finally{await c.end();}
}finally{
  try{
    if(oid){
      assert.equal((await admin.query('SELECT oid::text FROM pg_database WHERE datname=$1',[name])).rows[0]?.oid,oid);
      assert.equal(name,'dota_analytics');
      await admin.query('DROP DATABASE '+name+' WITH (FORCE)');

    }
  }finally{await admin.end();}
}
