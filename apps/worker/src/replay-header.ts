import {createHash} from 'node:crypto';
import * as zlib from 'node:zlib';
import {retryAfterMilliseconds} from '@dota/ingestion/opendota/client';

export class ReplayRateLimit extends Error {
  constructor(readonly waitMs:number){super('replay_rate_limited');}
}

const prefixBytes=512*1024;
const magic=Buffer.from('PBDEMS2\0');

export function parseReplayHeader(bytes:Buffer){
  if(!bytes.subarray(0,8).equals(magic))throw Error('invalid_demo');
  let offset=16,limit=bytes.length;
  function integer(){
    let result=0;
    for(let shift=0;shift<=28 && offset<limit;shift+=7){
      const byte=bytes[offset++]!;
      result+=(byte&127)*2**shift;
      if(byte<128 && result<=0xffffffff)return result;
    }
    throw Error('invalid_replay_integer');
  }
  if(integer()!==1)throw Error('missing_file_header');
  integer(); // Command tick.
  const length=integer(),start=offset;
  if(length===0 || length>8192 || start+length>limit)throw Error('incomplete_file_header');
  limit=start+length;
  let directory:string|undefined,signature=false;
  const seen=new Set<number>();
  while(offset<limit){
    const tag=integer(),field=Math.floor(tag/8),wire=tag%8;
    if(!field||seen.has(field))throw Error('invalid_replay_field');
    seen.add(field);
    if(wire===0){integer();continue;}
    if(wire!==2)throw Error('unsupported_replay_field');
    const size=integer();
    if(offset+size>limit)throw Error('incomplete_replay_field');
    const value=bytes.subarray(offset,offset+size);
    offset+=size;
    if(field===1)signature=value.equals(magic);
    if(field===6)directory=value.toString('utf8');
  }
  const version=Number(directory?.match(/(?:^|\/)dota_v([1-9]\d{0,8})\/dota\/?$/)?.[1]);
  if(!signature||!Number.isInteger(version))throw Error('unknown_replay_version');
  return {version,sha:createHash('sha256').update(bytes.subarray(start,limit)).digest('hex')};
}

export async function inspectReplayPrefix(prefix:Buffer){
  if(prefix.length!==prefixBytes||prefix.readUInt32LE(0)!==0xfd2fb528)throw Error('unsupported_replay_compression');
  const decoder=zlib.createZstdDecompress({chunkSize:16384,params:{[zlib.constants.ZSTD_d_windowLogMax]:23}});
  try{
    // One output chunk contains the bounded header. Discard the rest of the demo.
    decoder.end(prefix);
    for await(const chunk of decoder)return parseReplayHeader(chunk as Buffer);
    throw Error('empty_replay');
  }finally{decoder.destroy();}
}

export async function readReplayHeader(url:string){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),10000);
  try{
    const response=await fetch(url,{headers:{Range:'bytes=0-524287','Accept-Encoding':'identity'},redirect:'error',signal:controller.signal});
    if(response.status===429 || (response.status===503 && response.headers.has('retry-after')))
      throw new ReplayRateLimit(retryAfterMilliseconds(response.headers.get('retry-after'),Date.now())??60000);
    if(response.status!==206 || !/^bytes 0-524287\/[0-9]+$/.test(response.headers.get('content-range')??'') ||
      Number(response.headers.get('content-length'))!==prefixBytes || !response.body)throw Error('replay_range_unavailable');
    const bytes=Buffer.alloc(prefixBytes),reader=response.body.getReader();
    let used=0;
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      if(used+value.length>prefixBytes)throw Error('replay_range_overflow');
      bytes.set(value,used);used+=value.length;
    }
    return await inspectReplayPrefix(bytes.subarray(0,used));
  }finally{clearTimeout(timer);controller.abort();}
}
