// Bundle this entry separately. It never requests fresh rosters or provider data.
import assert from 'node:assert/strict';
import {createDatabase,sql,PreparationAuthority} from '../../../packages/db/dist/index.js';
import {prepareTeam} from './cycle.mjs';
import {refreshHistory} from './history.mjs';

export async function rehearseStage(db,archive,name,scope,expected){
 if(!/^prep_trial_[a-f0-9]{16}$/.test(name))throw Error('wrong_trial');
 const [context]=(await sql`SELECT current_database() AS database,current_user AS actor,
    has_table_privilege('player_account_evidence','INSERT') AS can_bind,
    has_table_privilege('provider_player_links','INSERT') AS can_link,
    has_column_privilege('app_users','password_hash','SELECT') AS secrets`.execute(db)).rows;
 assert.deepEqual(context,{database:name,actor:'dota-preparation',can_bind:false,can_link:false,secrets:false});
 const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(db)).rows;
 assert.equal(owners.length,1);
 const owner=owners[0].id,stage=scope.tournamentId,team=scope.providerTeamId;
 const [receipt]=(await sql`SELECT w.id::text,fetched_at FROM preparation_authority.worker_rosters w
   WHERE stage=${stage} ORDER BY w.id DESC LIMIT 1`.execute(db)).rows;
 assert.ok(receipt,'missing_roster');
 const links=async()=> (await sql`SELECT count(*)::int AS n FROM provider_player_links`.execute(db)).rows[0].n;
 const before=await links();
 const run=()=>db.transaction().execute(tx=>prepareTeam(tx,owner,scope,receipt.id));
 const first=await run();
 const result={receipt:receipt.id,fetchedAt:receipt.fetched_at,first};
 if(expected==='manual'){
  assert.deepEqual(first,{status:'review',changed:false,reasons:['shared_accounts_changed']});
  const pending=await sql`SELECT 1 FROM preparation_authority.history_demand
    WHERE stage=${stage} AND provider_team_id=${team}`.execute(db);
  assert.equal(pending.rows.length,0);
 }else if(expected==='missing'){
  assert.deepEqual(first,{status:'review',changed:false,reasons:['account_link_missing']});
 }else{
  assert.equal(expected,'verified');
  assert.deepEqual(first,{status:'review',changed:false,reasons:['roles_missing']});
  result.refresh=await refreshHistory(db,archive);
  assert.equal(result.refresh.fives,1);
  const [coverage]=(await sql`SELECT c.exact_maps,c.usable_maps,c.stable FROM preparation_authority.history_demand d
    JOIN preparation_authority.history_coverage c USING(accounts)
    WHERE stage=${stage} AND provider_team_id=${team}`.execute(db)).rows;
  assert.ok(coverage);
  result.coverage=coverage;
  result.second=await run();
  result.repeat=await run();
  assert.equal(result.repeat.changed,false);
  if(coverage.stable){
   assert.equal(result.second.status,'ready');
   assert.equal(result.repeat.status,'ready');
   const decision=await new PreparationAuthority(db,'restricted').current(owner,scope);
   assert.equal(decision?.origin,'automatic');
   result.roles=decision.selection.players.map(p=>({accountId:p.accountId,rolePos:p.rolePos}));
  }else{
   assert.deepEqual(result.second,first);
   assert.deepEqual(result.repeat,first);
  }
 }
 assert.equal(await links(),before);
 return result;
}

export async function runTrial(name,stage,team,expected){
 if(!/^prep_trial_[a-f0-9]{16}$/.test(name)||![stage,team].every(id=>/^[1-9]\d*$/.test(id))||
    !['manual','missing','verified'].includes(expected))throw Error('invalid_scope');
 const open=database=>createDatabase('postgresql://dota-preparation@localhost/'+database+'?host=/var/run/postgresql');
 const db=open(name),archive=open('dota_descriptive_history');
 try{
  console.log(JSON.stringify(await rehearseStage(db,archive,name,{tournamentId:stage,providerTeamId:team},expected)));
 }finally{await db.destroy();await archive.destroy();}
}
