import {parseArgs} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase} from '../../packages/db/dist/index.js';
import {capturePreparationMigration,planPreparationMigration,preparationMigrationAccess} from '../../apps/api/dist/modules/upcoming/preparation-migration.js';
import {PreparationScopeSchema} from '../../packages/contracts/dist/index.js';

// No apply/refresh/force options. URLs are environment-only and never printed.
let source,target;
try{
 const {values:v}=parseArgs({options:{'source-owner':{type:'string'},'target-owner':{type:'string'},scopes:{type:'string'},output:{type:'string'}}});
 if(!process.env.DATABASE_URL||!process.env.PREPARATION_TARGET_DATABASE_URL||!v['source-owner']||!v['target-owner']||!v.scopes||!v.output)throw Error('arguments');
 const scopes=PreparationScopeSchema.array().min(1).max(2000).parse(JSON.parse(await readFile(v.scopes,'utf8')));
 source=createDatabase(process.env.DATABASE_URL);target=createDatabase(process.env.PREPARATION_TARGET_DATABASE_URL);
 const a=await capturePreparationMigration(source,v['source-owner']),access=await preparationMigrationAccess(target);
 const report=access.readable?planPreparationMigration(a,await capturePreparationMigration(target,v['target-owner']),scopes):
  {format:'preparation-migration-blocked-v1',dryRun:true,executable:false,source:a,target:null,targetAccess:access,
   requestedTargetOwnerId:v['target-owner'],scopes,entries:[],blockers:['target_read_access_missing'],ownerMappingVerified:false};
 const body=JSON.stringify(report,null,2)+'\n';
 await writeFile(v.output,body,{flag:'wx',mode:0o600});
 const counts={};for(const e of report.entries)counts[e.action]=(counts[e.action]??0)+1;
 console.log(JSON.stringify({dryRun:true,executable:false,teams:report.entries.length,counts,blockers:report.blockers,
  sha256:createHash('sha256').update(body).digest('hex')}));
}catch{console.error('Не удалось подготовить план переноса: проверьте параметры, владельцев, доступ к БД и новый путь отчёта. Рабочие решения не изменены.');process.exitCode=1;}
finally{await source?.destroy();await target?.destroy();}
