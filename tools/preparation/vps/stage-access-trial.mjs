// Diagnostic only. Run twice on one private restore, before and after stage-accounts.sql.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDatabase,sql,PlayerCatalogueRepository} from '../../../packages/db/dist/index.js';
import {RostersCacheDataSchema} from '../../../packages/contracts/dist/index.js';
import {PreparationPreview} from '../../../apps/api/dist/modules/upcoming/preparation-preview.js';
import {stageReceipt,matchRegisteredFive} from '../../../apps/api/dist/modules/upcoming/stage-account-proof.js';
import {teamLabel} from '../../../apps/api/dist/modules/upcoming/tournament-map-receipt.js';
import {prepareTeam} from './cycle.mjs';

const [name,mode,...args]=process.argv.slice(2);
const includeChanged=args[0]==='--include-changed';
const stages=includeChanged?args.slice(1):args;
assert(/^prep_trial_[a-f0-9]{16}$/.test(name),'wrong_target');
assert(['before','after'].includes(mode)&&stages.length&&new Set(stages).size===stages.length);
assert(stages.every(id=>/^[1-9]\d{0,17}$/.test(id)));
const db=createDatabase('postgresql://dota-preparation@localhost/'+name+'?host=/var/run/postgresql');

async function inspect(tx){
 const [context]=(await sql`SELECT current_database() db,current_user AS actor,
    has_schema_privilege('tournament_maps','USAGE') AND has_table_privilege('tournament_maps.available','SELECT')
    AND has_column_privilege('public.stage_history_organizations','revoked_at','SELECT')
    AND has_column_privilege('public.tournament_history_organizations','revoked_at','SELECT') AS maps`.execute(tx)).rows;
 assert.deepEqual(context,{db:name,actor:'dota-preparation',maps:mode==='after'});
 const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
 assert.equal(owners.length,1);
 const owner=owners[0].id,links=new PlayerCatalogueRepository(tx),preview=new PreparationPreview(tx);
 const results=[];
 for(const stage of stages){
  const [roster]=(await sql`SELECT r.id::text,body,digest,fetched_at
    FROM preparation_authority.worker_rosters r JOIN preparation_authority.stage_scope s USING(stage)
    WHERE r.stage=${stage} AND s.watch_until>now() AND s.failure IS NULL AND s.next_at>now()
    ORDER BY r.id DESC LIMIT 1`.execute(tx)).rows;
  assert(roster,'no_active_roster');
  assert.equal(createHash('sha256').update(roster.body).digest('hex'),roster.digest);
  const {data,source}=RostersCacheDataSchema.parse(JSON.parse(roster.body));
  assert.equal(source.fetchedAt,roster.fetched_at.toISOString());
  const targets=(await sql`SELECT provider_team_id::text AS team,reasons FROM preparation_authority.worker_results
    WHERE stage=${stage} AND receipt_id=${roster.id} AND status='review'
    AND ('account_link_missing'=ANY(reasons) OR (${includeChanged} AND 'saved_five_changed'=ANY(reasons)))
    ORDER BY provider_team_id`.execute(tx)).rows;
  assert(targets.length,'no_missing_links');
  const receipt=mode==='after'?await stageReceipt(tx,stage):null;
  for(const {team,reasons} of targets){
   const scope={tournamentId:stage,providerTeamId:team};
   const entry=data.find(t=>t.providerTeamId===team);
   assert(entry);
   const anchors=[];
   for(const {providerPlayerId} of entry.players){
    const {rows}=await links.link(owner,providerPlayerId);
    if(rows.length===1)anchors.push({providerPlayerId,...rows[0]});
   }
   const check=await preview.inspect(owner,scope,roster.id);
   assert.notEqual(check.status,'unavailable','invalid_or_stale_receipt');
   const outcome=await prepareTeam(tx,owner,scope,roster.id);
   assert.notEqual(outcome.status,'unavailable','invalid_or_stale_receipt');
   const list=receipt?.list;
   const maps=list?.maps.filter(m=>m.status==='ready'&&m.sides.some(s=>teamLabel(s.name)===teamLabel(entry.name)));
   const candidate=list&&matchRegisteredFive(data,team,anchors,list,check.checkedAt);
   const changed=reasons.includes('saved_five_changed');
   if(changed)assert(outcome.status==='review'&&!outcome.changed&&outcome.reasons.includes('saved_five_changed'),
     'saved_five_guard');
   results.push({stage,team,name:entry.name,receipt:roster.id,fetchedAt:source.fetchedAt,links:anchors.length,
    ...(includeChanged?{control:changed,rosterSha256:roster.digest,mapSha256:receipt?.digest??null}:{}),
    source:!list?null:'grid' in list?'valve':'opendota',teamMaps:maps?.length??null,
    mapDays:maps?new Set(maps.map(m=>m.startedAt.slice(0,10))).size:null,
    candidates:candidate?.accounts.length??0,verified:check.proofs?.stageAccounts?.accounts.length??0,
    status:outcome.status,reasons:outcome.reasons});
  }
 }
 return results;
}

try{
 // Keep worker effects local to a single rolled-back transaction. Never run on a live DB.
 const rollback=new Error('end_comparison');
 let report;
 try{
  await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
   report=await inspect(tx);
   throw rollback;
  });
  assert.fail('rollback_required');
 }catch(e){if(e!==rollback)throw e;}
 console.log(JSON.stringify({mode,results:report}));
}catch(error){
 console.error('stage_account_comparison_failed',error.code??error.name,
  error.code==='ERR_ASSERTION'?error.message.slice(0,90):'');
 process.exitCode=1;
}finally{await db.destroy()}
