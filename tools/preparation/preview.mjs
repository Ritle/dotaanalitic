import {parseArgs} from 'node:util';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {CatalogIdSchema,RostersCacheDataSchema} from '../../packages/contracts/dist/index.js';
import {PreparationPreview} from '../../apps/api/dist/modules/upcoming/preparation-preview.js';

// Diagnostic only. There deliberately is no apply/force/refresh option.
const {values}=parseArgs({options:{tournament:{type:'string'},team:{type:'string'},output:{type:'string'}}});
if(!process.env.DATABASE_URL||!values.tournament||!values.output)throw Error('Usage: node --env-file=.env tools/preparation/preview.mjs --tournament ID [--team ID] --output FILE');
const tournamentId=CatalogIdSchema.parse(values.tournament),team=values.team?CatalogIdSchema.parse(values.team):null;
const db=createDatabase(process.env.DATABASE_URL);
try{
 const input=await db.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
  if(owners.length!==1)throw Error('Exactly one active database owner required; no implicit cross-PC owner mapping');
  const row=(await sql`SELECT payload FROM upcoming_source_cache WHERE cache_key=${'tournament:'+tournamentId}`.execute(tx)).rows[0];
  const parsed=RostersCacheDataSchema.safeParse(row?.payload);
  if(!team&&!parsed.success)throw Error('Tournament roster unavailable; use --team for a diagnostic reason');
  return {owner:owners[0].id,teamIds:team?[team]:[...new Set(parsed.data.data.map(t=>t.providerTeamId))]};
 });
 const reports=[];
 for(const providerTeamId of input.teamIds)reports.push(await new PreparationPreview(db).read(input.owner,{tournamentId,providerTeamId}));
 const body=JSON.stringify({format:'preparation-preview-v1',dryRun:true,ownerId:input.owner,tournamentId,reports},null,2)+'\n';
 await writeFile(values.output,body,{flag:'wx'});
 console.log(JSON.stringify({dryRun:true,teams:reports.length,ready:reports.filter(r=>r.status==='ready').length,
  review:reports.filter(r=>r.status==='review').length,unavailable:reports.filter(r=>r.status==='unavailable').length,
  reasons:[...new Set(reports.flatMap(r=>r.reasons))],sha256:createHash('sha256').update(body).digest('hex')}));
}catch(error){console.error('Preparation preview failed:',error.code??'invalid_input_or_database');process.exitCode=1;}
finally{await db.destroy();}
