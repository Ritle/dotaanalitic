import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {archiveMaps,parseRegistry,previousSlots} from '../accounts.mjs';
import {feedHistoryRevision} from '../../dl30-shared-history.mjs';

const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite',{paths:[resolve('apps/web')]})]}));
const root='tools/research/bo3-vps/accounts-service',out='.tools/bo3-accounts-service-qa/release';
const receipt=JSON.parse(await readFile(process.argv[2]));
const now=new Date().toISOString();
const registry=parseRegistry(receipt,now).filter(p=>p.name?.trim() &&
  p.steamid===String(76561197960265728n+BigInt(p.account_id))).map(({name,account_id,steamid})=>({name,account_id,steamid}));
const past=await previousSlots(now);
const original=await archiveMaps();
const side=slots=>slots.map(({accountId})=>({accountId}));
const maps=original.maps.map(({matchId,isPro,startedAtUs,completedAtUs,labelVerifiedAtUs,fetchedAtUs,teamA,teamB})=>
  ({matchId,isPro,startedAtUs,completedAtUs,labelVerifiedAtUs,fetchedAtUs,teamA:side(teamA),teamB:side(teamB)}));
assert(past.length===22&&maps.length===10&&registry.length>0);
await mkdir(out,{recursive:true});
await writeFile(out+'/directory.json',JSON.stringify({format:'bo3-lookup-v1',openDota:receipt.sha256,
  fetchedAt:receipt.fetchedAt,registry,past,history:{snapshotAtUs:original.snapshotAtUs,maps}}));
await build({entryPoints:[root+'/service.mjs'],bundle:true,format:'esm',platform:'node',target:'node22',
  outfile:out+'/service.mjs',external:['pg-native'],banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}});
const files=['reports.sql','sources.sql','role.sql','install.sh','dota-bo3-accounts.service','dota-bo3-accounts.timer'];
for(const name of files)await copyFile(root+'/'+name,out+'/'+name);
const sha=data=>createHash('sha256').update(data).digest('hex');
const sums=[feedHistoryRevision.artifactSha256+'  history.gz'];
for(const name of ['service.mjs','directory.json',...files])sums.push(sha(await readFile(out+'/'+name))+'  '+name);
await writeFile(out+'/SHA256SUMS',sums.join('\n')+'\n');
console.log(JSON.stringify({release:sha(await readFile(out+'/SHA256SUMS')),names:registry.length,maps:maps.length}));
