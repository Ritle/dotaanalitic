import {sign,verify,createPublicKey} from 'node:crypto';
import {createRequire} from 'node:module';
import {sql} from '../../packages/db/dist/index.js';
import {CatalogIdSchema} from '../../packages/contracts/dist/index.js';
import {complete,reportSchema,accountsSchema,originSchema,keyOf,collect,reports} from '../../apps/api/dist/modules/lineup-sync/snapshot.js';
import {deliver} from '../../apps/api/dist/modules/lineup-sync/registry.js';
import {head,requireMatch} from './exchange.mjs';
import {hash} from './decisions.mjs';
const {z}=createRequire(new URL('../../apps/api/package.json',import.meta.url))('zod');
const digest=z.string().regex(/^[a-f0-9]{64}$/);
export const scopedManifest=z.object({format:z.literal('owner-lineup-peer-v2'),origin:originSchema,
 main:digest.nullable(),extra:digest,rows:z.array(complete.extend({tournamentId:CatalogIdSchema}).strict()).max(2000)}).strict()
 .refine(r=>new Set(r.rows.map(keyOf)).size===r.rows.length&&(r.main!==null||r.rows.length===0));
export function sealScoped(input,key){const data=scopedManifest.parse(input);return {data,signature:sign(null,Buffer.from(JSON.stringify(data)),key).toString('base64')};}
export function openScoped(file,origin,pub){
 const key=createPublicKey({type:'spki',format:'der',key:Buffer.from(pub,'base64')}),data=scopedManifest.parse(file.data);
 requireMatch(data.origin===origin&&key.asymmetricKeyType==='ed25519'&&verify(null,Buffer.from(JSON.stringify(data)),key,Buffer.from(file.signature,'base64')),'scoped_signature');return data;
}
export async function readScoped(remote,origin){
 const full=await head(remote,'shared-confirmed-lineups-v2',origin),extra=await head(remote,'shared-lineup-selections-v1',origin);
 if(!extra)return null;
 const selections=accountsSchema.parse(extra.body);requireMatch(selections.origin===origin,'scoped_origin');
 const selected=selections.selections.filter(r=>r.tournamentId);
 requireMatch(new Set(selected.map(keyOf)).size===selected.length,'scoped_duplicate');
 const report=full?reportSchema.parse(full.body):null;
 requireMatch(!report||report.origin===origin&&report.format==='shared-confirmed-lineups-v2','scoped_origin');
 const rows=report?.lineups??[],unavailable=report?.unavailable??[];
 requireMatch(selected.length===rows.length+unavailable.length,'scoped_index');
 for(const item of selected){
  const row=rows.find(r=>keyOf(r)===keyOf(item));
  if(!row){requireMatch(unavailable.some(r=>typeof r==='object'&&keyOf(r)===keyOf(item)),'scoped_index');continue;}
  requireMatch(row.bindingRevision===item.bindingRevision&&row.boundAt===item.boundAt&&row.roleRevision===item.roleRevision&&
   item.pendingAccounts===null&&item.separateRoles===null,'scoped_index');
 }
 return scopedManifest.parse({format:'owner-lineup-peer-v2',origin,main:full?.digest??null,extra:extra.digest,rows});
}
export async function readScopedSigned(remote,origin,pub){
 const source=await readScoped(remote,origin);if(!source)return null;
 const signed=await head(remote,'owner-lineup-peer-v2',origin);
 if(!signed)return null; // An older device has not opted into V2 yet.
 const data=openScoped(signed.body,origin,pub);
 if(data.main!==source.main||data.extra!==source.extra)return null; // Wait for the next signed publication.
 requireMatch(JSON.stringify(data)===JSON.stringify(source),'scoped_outdated');return data;
}
export async function publishScoped(local,remote,origin,key,send){
 const items=await collect(local);
 if(send&&items.length)await deliver(local,remote,origin);
 const data=await remote.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);return readScoped(tx,origin);
 });
 if(!data)return null;
 const files=reports(origin,items),extra=files.find(r=>r.format==='shared-lineup-selections-v1'),full=files.find(r=>r.format==='shared-confirmed-lineups-v2');
 requireMatch(extra&&hash(JSON.stringify(extra))===data.extra&&(full?hash(JSON.stringify(full))===data.main:data.main===null),'scoped_publish_pending');
 if(!send)return data;
 const name='owner-lineup-peer-v2-'+origin+'.json',body=Buffer.from(JSON.stringify({format:data.format,...sealScoped(data,key)})),sha=hash(body);
 await remote.transaction().execute(async tx=>{
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name},0))`.execute(tx);
  requireMatch(JSON.stringify(await readScoped(tx,origin))===JSON.stringify(data),'scoped_source_changed');
  if((await head(tx,'owner-lineup-peer-v2',origin))?.digest===sha)return;
  const index=Buffer.from(JSON.stringify({format:'shared-research-report-v1',name,reportFormat:'owner-lineup-peer-v2',sha256:sha}));
  for(const file of [body,index])await sql`INSERT INTO research_artifacts(sha256,body) VALUES(${hash(file)},${file}) ON CONFLICT(sha256) DO NOTHING`.execute(tx);
 });
 requireMatch((await head(remote,'owner-lineup-peer-v2',origin))?.digest===sha,'scoped_receipt');return data;
}
