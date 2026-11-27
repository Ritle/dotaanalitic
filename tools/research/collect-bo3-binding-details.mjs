import {randomUUID} from 'node:crypto';
import {link,mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {createDatabase} from '../../packages/db/dist/index.js';
import {OpenDotaClient,OpenDotaError,PostgresProviderBudget,parseSource} from '../../packages/ingestion/dist/index.js';
import {previewBo3Binding,sha} from './bo3-binding-preview.mjs';
import {defaultArchive,loadBindingArchive} from './load-bo3-binding-archive.mjs';

async function readOptional(path) {
  try { return await readFile(path,'utf8'); }
  catch (error) { if (error.code!=='ENOENT') throw error; return null; }
}

// Publish only complete files. If a concurrent run wins the link, use its receipt.
async function retain(path,contents) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temporary,contents,{flag:'wx',flush:true});
    try { await link(temporary,path); }
    catch (error) { if (error.code!=='EEXIST') throw error; }
  } finally {
    await unlink(temporary).catch(error=>{ if (error.code!=='ENOENT') throw error; });
  }
  return readFile(path,'utf8');
}

function checkReceipt(text,matchId) {
  const receipts=JSON.parse(text);
  if (!Array.isArray(receipts) || receipts.length!==1 || typeof receipts[0]?.body!=='string')
    throw new Error('DETAIL_CACHE_INVALID');
  const [detail]=receipts;
  const parsed=parseSource({source:detail.source,rawBody:detail.body},matchId);
  if (!parsed.match) throw new Error('DETAIL_CACHE_INVALID');
  return detail;
}

export async function collectBo3Details(fixture,archivePath,directory,makeClient) {
  const initial=loadBindingArchive(archivePath);
  let preview=previewBo3Binding(fixture,initial);
  const result={archivePath,reused:[],downloaded:[],attempts:0,error:null,preview};
  // An incomplete bracket or an unverified roster must be resolved before spending quota.
  if (preview.reasons.some(reason=>reason!=='DETAIL_MISSING') || !preview.reasons.length) return result;
  const missing=preview.maps.filter(map=>map.reason==='DETAIL_MISSING').map(map=>map.openDotaMatchId);
  const detailPins=[];
  const archive={...initial,details:initial.details.slice()};
  await mkdir(directory,{recursive:true});
  const pending=[];
  for (const id of missing) {
    const path=join(directory,'match-'+id+'.json').split(sep).join('/');
    const existing=await readOptional(path);
    if (existing===null) pending.push({id,path});
    else {
      archive.details.push(checkReceipt(existing,id));
      detailPins.push({path,sha256:sha(existing)});
      result.reused.push(id);
    }
  }
  const client=pending.length && previewBo3Binding(fixture,archive).reasons.every(reason=>reason==='DETAIL_MISSING')
    ? makeClient(pending.length) : null;
  for (const {id,path} of client?pending:[]) {
    try {
      const observation=await client.getMatchSource(id);
      const text=JSON.stringify([{body:observation.rawBody,source:observation.source}])+'\n';
      checkReceipt(text,id);
      const saved=await retain(path,text);
      archive.details.push(checkReceipt(saved,id));
      detailPins.push({path,sha256:sha(saved)});
      result.downloaded.push(id);
      if (previewBo3Binding(fixture,archive).reasons.some(reason=>reason!=='DETAIL_MISSING')) break;
    } catch (error) {
      if (!(error instanceof OpenDotaError)) throw error;
      result.error={matchId:id,code:error.code,httpStatus:error.status,retryAfterMs:error.retryAfterMs};
      break;
    }
  }
  result.attempts=client?.requestsUsed??0;
  if (detailPins.length) {
    detailPins.sort((a,b)=>a.path.localeCompare(b.path));
    const manifest={...initial.manifest,details:[...initial.manifest.details,...detailPins]};
    const contents=JSON.stringify(manifest,null,2)+'\n';
    const path=join(directory,'archive-'+sha(contents)+'.json').split(sep).join('/');
    if (await retain(path,contents)!==contents) throw new Error('GENERATED_MANIFEST_CONFLICT');
    result.archivePath=path;
    preview=previewBo3Binding(fixture,loadBindingArchive(path));
    result.preview=preview;
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    const {values,positionals}=parseArgs({allowPositionals:true,options:{
      archive:{type:'string',default:defaultArchive},output:{type:'string'}
    }});
    const [fixture]=positionals;
    if (positionals.length!==1 || !/^[1-9]\d{0,18}$/.test(fixture))
      throw new Error('FIXTURE_ID_INVALID');
    const result=await collectBo3Details(fixture,values.archive,values.output??join('.tools','bo3-details-'+fixture),limit=>{
      db=createDatabase(process.env.DATABASE_URL);
      const limits={rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)};
      return new OpenDotaClient({attempts:1,maxRequests:limit,requestsPerMinute:limits.rpm,apiKey:process.env.OPENDOTA_API_KEY},
        {budget:new PostgresProviderBudget(db,limits)});
    });
    console.log(JSON.stringify(result,null,2));
    if (result.preview.status!=='ready_for_review') process.exitCode=2;
  } catch (error) {
    console.error('Сбор подробностей прерван.',/^[A-Z_]+$/.test(error.message)?error.message:'ARCHIVE_COLLECTION_FAILED');
    process.exitCode=1;
  } finally { await db?.destroy(); }
}
