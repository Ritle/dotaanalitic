import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {sql,createDatabase,canonicalContextJson} from '../../packages/db/dist/index.js';
import {readConfig} from '../../apps/api/dist/config.js';
import {GeneralLineups,generalBinding,generalRoles,matchesGeneral} from '../../apps/api/dist/modules/lineup-sync/general.js';
import {withOperations} from '../../apps/api/dist/modules/lineup-sync/transport.js';

export function verifyOperator(origin,access){
  if(!['pc1','pc2'].includes(origin)||access?.login!=='dota_registry_'+origin||
     access.can_save!==true||access.direct_dml!==false)throw Error('operator_access');
}

// Summarize only counts and a digest over portable IDs. Never publish local identifiers.
export function summarize(heads,bindings){
  const summary={teams:heads.length,withRoles:0,matched:0,mappedRoles:0,missing:0,different:0,unverified:0};
  for(const head of heads){
    if(head.lineup)summary.withRoles++;
    const local=bindings.get(head.provider_team_id);
    if(!local){summary.missing++;continue;}
    if(local.providerTeamId!==head.provider_team_id||!matchesGeneral(local.players,head)){
      summary.different++;continue;
    }
    if(!local.usable||local.players.some(p=>p.identityStatus!=='verified')){
      summary.unverified++;continue;
    }
    summary.matched++;
    if(generalRoles(local,head))summary.mappedRoles++;
  }
  const digest=createHash('sha256').update(canonicalContextJson(heads.map(h=>({
    team:h.provider_team_id,revision:h.revision,accounts:h.accounts,lineup:h.lineup,
    confirmedAt:h.roles_confirmed_at?.toISOString()??null
  })).sort((a,b)=>a.team<b.team?-1:a.team>b.team?1:0))).digest('hex');
  const ready=heads.length>0&&summary.matched===heads.length&&summary.mappedRoles===summary.withRoles;
  return {...summary,digest,ready};
}

async function readOnly(db,read){
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    return read(tx);
  });
}

async function check(){
  const config=readConfig(),origin=config.LINEUP_SYNC_ORIGIN;
  if(!['pc1','pc2'].includes(origin)||process.argv.length!==3||process.argv[2]!==origin)throw Error('client_origin');
  const heads=await withOperations(config.RESEARCH_DATABASE_URL,config.LINEUP_SYNC_SSH_DIR,db=>readOnly(db,async tx=>{
    const access=(await sql`SELECT session_user AS login,
      has_function_privilege(current_user,'preparation_authority.save_general_lineup(bigint,integer,uuid,text,jsonb)','EXECUTE') AS can_save,
      has_table_privilege(current_user,'preparation_authority.general_lineups','INSERT, UPDATE, DELETE, TRUNCATE') AS direct_dml`.execute(tx)).rows[0];
    verifyOperator(origin,access);
    const client=new GeneralLineups(fn=>fn(tx));
    const teams=(await sql`SELECT provider_team_id FROM preparation_authority.current_general_lineups`.execute(tx)).rows;
    return Promise.all(teams.map(t=>client.current(t.provider_team_id)));
  }));
  const db=createDatabase(config.DATABASE_URL);
  try{
    const bindings=await readOnly(db,async tx=>{
      const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
      if(owners.length!==1)throw Error('client_owner');
      const teams=(await sql`SELECT DISTINCT ON(provider_team_id) provider_team_id,team_id
        FROM expected_roster_catalogue_bindings WHERE owner_user_id=${owners[0].id}::uuid
        AND binding#>>'{source,tournamentId}' IS NULL ORDER BY provider_team_id,revision DESC`.execute(tx)).rows;
      const byTeam=new Map(teams.map(t=>[t.provider_team_id,t.team_id]));
      const local=new Map();
      for(const row of heads){
        const id=byTeam.get(row.provider_team_id);
        if(id)local.set(row.provider_team_id,await generalBinding(tx,id));
      }
      return local;
    });
    const report={format:'general-client-check-v1',origin,at:new Date().toISOString(),readOnly:true,...summarize(heads,bindings)};
    console.log(JSON.stringify(report));
    if(!report.ready)process.exitCode=2;
  }finally{await db.destroy();}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  check().catch(error=>{
    const reason=['client_origin','client_owner','operator_access','general_lineup_conflict','general_lineup_unavailable'].includes(error.message)?error.message:'database_or_tunnel';
    console.error('General lineup check failed',reason);
    process.exitCode=1;
  });
}
