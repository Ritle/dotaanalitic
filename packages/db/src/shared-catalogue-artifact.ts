import {createHash} from 'node:crypto';
import {sql,type Executor} from './index.js';

export const catalogueFormat='shared-team-player-catalogue-v1';
export const catalogueReportPrefix='dota-team-player-catalogue-';
export const catalogueWriterLock=20361203;
const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"'+catalogueReportPrefix);
function decode(bytes:Buffer,expected:string){
  if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('catalogue_digest_mismatch');
  return JSON.parse(bytes.toString('utf8'));
}
export async function latestCatalogueEntry(tx:Executor){
  const {rows:[row]}=await sql<{body:Buffer;sha256:string;stored_at:Date}>`
    SELECT body,sha256,stored_at FROM public.research_artifacts
    WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR ${prefix.length}) END = ${prefix}
    ORDER BY stored_at DESC,sha256 LIMIT 1`.execute(tx);
  if(!row)return null;
  const entry=decode(row.body,row.sha256);
  if(entry.format!=='shared-research-report-v1'||entry.reportFormat!==catalogueFormat||
    typeof entry.name!=='string'||!/^dota-team-player-catalogue-[a-zA-Z0-9._-]+\.json$/.test(entry.name)||
    typeof entry.sha256!=='string'||!/^[a-f0-9]{64}$/.test(entry.sha256))throw Error('invalid_catalogue_index');
  if(entry.originDigests!==undefined&&(!entry.originDigests||typeof entry.originDigests!=='object'||
    Array.isArray(entry.originDigests)||Object.entries(entry.originDigests).some(([k,v])=>
      !['pc1','pc2'].includes(k)||typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))))throw Error('invalid_catalogue_origins');
  return {indexSha256:row.sha256,name:entry.name as string,sha256:entry.sha256 as string,publishedAt:row.stored_at.toISOString(),
    originDigests:entry.originDigests as Partial<Record<'pc1'|'pc2',string>>|undefined};
}
export async function readCatalogueBody(tx:Executor,sha256:string):Promise<unknown>{
  const {rows:[artifact]}=await sql<{body:Buffer}>`
    SELECT body FROM public.research_artifacts WHERE sha256=${sha256}`.execute(tx);
  if(!artifact)throw Error('missing_catalogue_payload');
  return decode(artifact.body,sha256);
}
