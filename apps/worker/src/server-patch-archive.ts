import {createHash} from 'node:crypto';
import {z} from 'zod';
import {retryAfterMilliseconds} from '@dota/ingestion/opendota/client';

const repository='SteamTracking/GameTracking-Dota2';
const commits=z.array(z.object({sha:z.string().regex(/^[0-9a-f]{40}$/),commit:z.object({message:z.string()})})).max(30);
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

export class ArchiveLimit extends Error {
  constructor(readonly waitMs:number){super('archive_rate_limited');}
}

async function download(url:string,limit:number,fetcher:typeof fetch){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),15000);
  try{
    const response=await fetcher(url,{redirect:'error',signal:controller.signal,headers:{'User-Agent':'dota-pro-analytics'}});
    if(response.status===403 || response.status===429 || (response.status===503 && response.headers.has('retry-after'))){
      const reset=Number(response.headers.get('x-ratelimit-reset'))*1000-Date.now();
      throw new ArchiveLimit(Math.max(60000,Number.isFinite(reset)?reset:0,retryAfterMilliseconds(response.headers.get('retry-after'),Date.now())??0));
    }
    if(!response.ok||!response.body||Number(response.headers.get('content-length'))>limit)throw Error('archive_response_unavailable');
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];
    let size=0;
    while(true){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;if(size>limit)throw Error('archive_body_limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks,size);
  }finally{clearTimeout(timer);controller.abort();}
}

export async function inspectServerPatch(version:number,mapStartedAt:Date,fetcher:typeof fetch=fetch){
  const until=new Date(Math.min(Date.now(),mapStartedAt.getTime()+86400000)).toISOString();
  const url=new URL(`https://api.github.com/repos/${repository}/commits`);
  url.search=new URLSearchParams({path:'game/dota/steam.inf',until,per_page:'30'}).toString();
  const list=commits.parse(JSON.parse((await download(url.href,4*1024*1024,fetcher)).toString()));
  const found=list.filter(row=>row.commit.message.startsWith(version+' |'));
  if(found.length!==1)return null;
  const entry=found[0]!,revision=entry.sha;
  const builds=[...entry.commit.message.matchAll(/^https:\/\/steamdb\.info\/patchnotes\/([1-9]\d*)\/$/gm)];
  if(builds.length!==1)return null;
  const base=`https://raw.githubusercontent.com/${repository}/${revision}/game/dota/`;
  const inf=await download(base+'steam.inf',32768,fetcher);
  const fields=inf.toString().split(/\r?\n/);
  const exact=(key:string,value:string)=>fields.filter(row=>row.startsWith(key+'=')).length===1 && fields.includes(key+'='+value);
  if(!exact('appID','570')||!exact('ServerVersion',String(version))||!exact('ClientVersion',String(version)))return null;
  const notes=await download(base+'pak01_dir/patchnotes/patchnotes.vdpn',8*1024*1024,fetcher);
  const manifest=notes.toString();
  if(!/^"patch_manifest"\s*\{/.test(manifest))return null;
  const last=manifest.match(/^\t\t"patch_name"\s+"patch (\d+\.\d+[a-z]?)"\s*\r?\n\t\t"patch_date"\s+"(\d{4}-\d{2}-\d{2})"\s*\}\s*\}\s*$/m);
  // Anchor at the actual end; each earlier entry also ends in a closing brace.
  if(!last||last.index!+last[0].length!==manifest.length)return null;
  return {patchLabel:last[1]!,revision,steamBuildId:builds[0]![1]!,steamInfSha256:digest(inf),patchNotesSha256:digest(notes)};
}
