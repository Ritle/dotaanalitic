import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {leagueRosterOriginal,leagueMapOriginal,parseArchiveIndex} from '../../packages/ingestion/dist/index.js';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function pinned(path,hash) {
  const bytes=readFileSync(path);
  assert.equal(sha(bytes),hash);
  return JSON.parse(bytes);
}
export function candidates(rosters,history) {
  const accounts=pinned(rosters,'fb9eb6692a6fb1fb4a5ef4933f0729be415cc5d1b899a12f9bc851ecc9c9fc26');
  const previous=pinned(history,'9ace80d2870bfcae7a5a689834d63708ae57b8aa3757cb17aa5183cc1e6ad670');
  const targets=accounts.finals.filter(f=>f.readyAfter).map(f=>{
    const t=previous.finals.find(t=>t.id===f.id);
    assert(t && f.name===t.name);
    return {name:t.name,id:t.id,league:t.league,series:t.series,maps:t.maps,start:new Date(t.start*1000).toISOString()};
  });
  assert.equal(new Set(targets.map(t=>t.id)).size,6);
  return targets;
}

const stamp=date=>date.toISOString().replace(/\D/g,'').slice(0,14);
export function archiveQuery(t,kind) {
  assert(['league','map'].includes(kind));
  const original=kind==='league'?leagueRosterOriginal(t.league):leagueMapOriginal(t.league,t.maps[0]);
  const from=new Date(Date.parse(t.start)-30*86400000), until=new Date(Date.parse(t.start)-1000);
  const url=new URL('https://web.archive.org/cdx/search/cdx');
  url.search=new URLSearchParams({url:original,output:'json',filter:'statuscode:200',from:stamp(from),to:stamp(until),
    fl:'timestamp,original,digest',limit:'-5'}).toString();
  return {original,url,from};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [rosters,history,dir]=process.argv.slice(2);
  mkdirSync(dir,{recursive:true});
  // Query indexes only. An index entry is a lead, never evidence of five participants.
  let rateLimited=false;
  for (const t of candidates(rosters,history)) {
    for (const kind of ['league','map']) {
      const file=join(dir,t.id+'-'+kind+'.json');
      if (existsSync(file)) continue;
      const {original,url,from}=archiveQuery(t,kind);
      const observation={id:t.id,kind,original,url:url.href,checkedAt:new Date().toISOString(),status:'skipped_rate_limit'};
      if (!rateLimited) try {
        const response=await fetch(url,{signal:AbortSignal.timeout(12000),redirect:'error'});
        observation.http=response.status;
        if (response.status===429) rateLimited=true;
        observation.status='http_error';
        if (response.ok) {
          const bytes=Buffer.from(await response.arrayBuffer());
          observation.payloadSha256=sha(bytes);
          const records=parseArchiveIndex(JSON.parse(bytes),original,t.start);
          assert(records.every(row=>row.capturedAt>=from.toISOString()));
          Object.assign(observation,{records,status:records.length?'prior_capture':'no_index_entry'});
        }
      } catch(e) {observation.status=e.name==='TimeoutError'?'timeout':'unverified_response';}
      writeFileSync(file,JSON.stringify(observation)+'\n',{flag:'wx'});
      console.log(t.id,kind,observation.status);
      if (!rateLimited) await delay(1250);
    }
  }
}
