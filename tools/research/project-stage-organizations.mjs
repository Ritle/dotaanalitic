import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {open,readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const id=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const account=value=>id(value)&&BigInt(value)<=4294967295n;
const unique=values=>new Set(values).size===values.length;
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const pair=values=>values.length===2&&values.every(id)&&unique(values);
const registryPath=new URL('../../apps/api/src/modules/upcoming/reviewed-stage-organizations.json',import.meta.url);

function orientation(meeting,teams,map,series){
 if(!pair([map.radiant,map.dire])||!series.teams.includes(map.radiant)||!series.teams.includes(map.dire))return null;
 const sides=[map.radiantAccounts,map.direAccounts];
 if(sides.some(s=>s.length!==5||!s.every(account))||!unique(sides.flat()))return null;
 const native=[map.radiant,map.dire];
 const result=[];
 for(const entrant of meeting.teams){
  const known=teams.get(entrant)?.accounts??[];
  if(known.length<4||known.length>5)return null;
  const counts=sides.map(side=>side.filter(a=>known.includes(a)).length);
  const index=counts.findIndex(n=>n>=4);
  if(index<0||counts[1-index]>1)return null;
  result.push(native[index]);
 }
 return pair(result)?result:null;
}

export function projectStage(evidence,annual,annualSha,evidenceSha){
 assert.equal(evidence.format,'annual-stage-organization-evidence-v1');
 assert.equal(annual.format,'pandascore-annual-team-link-audit-v1');
 assert.equal(annualSha,evidence.annualSha256,'Annual report revision mismatch');
 assert(digest(annualSha)&&digest(evidenceSha)&&time(evidence.reviewedAt));
 const {stage,leagueId,meetings,series,maps,sources,reviewedAt}=evidence;
 assert(id(stage.id)&&id(leagueId)&&annual.localLeagues.some(l=>l.id===leagueId));
 assert.deepEqual(annual.stages.filter(s=>s.id===stage.id),[stage],'Stage membership differs from annual report');
 assert(stage.teams.every(id)&&unique(stage.teams));
 assert.equal(sources.meetings.endpoint,`/tournaments/${stage.id}/matches?sort=id&per_page=100&page=1`);
 assert.equal(sources.rosters.endpoint,`/tournaments/${stage.id}/rosters`);
 assert.equal(sources.grid.url,`https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=${leagueId}&delay_seconds=0`);
 const gridMaps=new Set(series.flatMap(s=>s.maps));
 for(const source of sources.details){
  assert(source.provider==='opendota'&&/^\/matches\/[1-9]\d*$/.test(source.endpoint)&&gridMaps.has(source.endpoint.slice(9)));
 }
 for(const source of [sources.meetings,sources.rosters,sources.grid,...sources.details]){
  assert(digest(source.payloadSha256)&&time(source.fetchedAt)&&Date.parse(source.fetchedAt)<=Date.parse(reviewedAt),'Invalid observation');
 }
 assert(unique(series.map(s=>s.id))&&unique(series.flatMap(s=>s.maps))&&unique(meetings.map(m=>m.id))&&unique(maps.map(m=>m.id)),'Duplicate meeting, series or map');
 assert(series.every(s=>id(s.id)&&time(s.startedAt)&&s.maps.length&&s.maps.every(id)));
 assert(meetings.every(m=>id(m.id)&&time(m.startedAt)&&pair(m.teams)&&m.teams.every(t=>stage.teams.includes(t))&&Number.isInteger(m.gameCount)&&m.gameCount>0));
 assert(maps.every(m=>gridMaps.has(m.id)&&time(m.startedAt)&&Date.parse(m.startedAt)<=Date.parse(reviewedAt)));
 assert(unique(evidence.teams.map(t=>t.id))&&evidence.teams.every(t=>stage.teams.includes(t.id)&&t.accounts.every(account)));
 for(const t of evidence.teams){
  if(t.registeredAccounts===undefined)continue;
  assert(t.registeredAccounts.length>5&&t.registeredAccounts.every(account)&&unique(t.registeredAccounts)&&
   t.accounts.length===5&&unique(t.accounts)&&t.accounts.every(a=>t.registeredAccounts.includes(a))&&
   Number.isInteger(t.bindingRevision)&&t.bindingRevision>0,'Invalid saved lineup subset');
 }
 const entrants=new Map(evidence.teams.map(t=>[t.id,t]));
 // A conflicting account assignment cannot identify either entrant.
 const all=evidence.teams.flatMap(t=>t.registeredAccounts??t.accounts);
 for(const [key,t] of entrants)if(t.accounts.some(a=>all.indexOf(a)!==all.lastIndexOf(a)))entrants.delete(key);
 const byMap=new Map(maps.map(m=>[m.id,m]));
 const matches=[],unresolved=[],possibleUses=new Map();
 for(const m of meetings){
  const options=[];
  for(const s of series){
   if(!pair(s.teams)||s.maps.length!==m.gameCount||Math.abs(Date.parse(s.startedAt)-Date.parse(m.startedAt))>90*60_000)continue;
   const protocols=s.maps.map(i=>byMap.get(i)).filter(Boolean);
   if(!protocols.length)continue;
   const assignments=protocols.map(p=>orientation(m,entrants,p,s));
   const first=assignments[0];
   if(!first||!assignments.every(a=>a&&a[0]===first[0]&&a[1]===first[1]))continue;
   options.push({meeting:m.id,series:s.id,pandas:m.teams,native:first,mapIds:protocols.map(p=>p.id)});
  }
  for(const candidate of options)possibleUses.set(candidate.series,(possibleUses.get(candidate.series)??0)+1);
  if(options.length===1)matches.push(options[0]);
  else unresolved.push(m.id);
 }
 const links=new Map(),reverse=new Map(),accepted=[];
 for(const m of matches){
  if(possibleUses.get(m.series)!==1){unresolved.push(m.meeting);continue;}
  accepted.push(m);
  for(const [i,panda] of m.pandas.entries()){
   const native=m.native[i];
   if(!links.has(panda))links.set(panda,new Map());
   if(!links.get(panda).has(native))links.get(panda).set(native,new Set());
   for(const mid of m.mapIds)links.get(panda).get(native).add(mid);
   if(!reverse.has(native))reverse.set(native,new Set());
   reverse.get(native).add(panda);
  }
 }
 const teams={};
 for(const [panda,options] of links){
  if(options.size!==1)continue;
  const [[externalTeamId,ids]]=options;
  const name=entrants.get(panda).name;
  if(reverse.get(externalTeamId).size!==1||!name?.trim())continue;
  const matchIds=[...ids].sort((a,b)=>Date.parse(byMap.get(b).startedAt)-Date.parse(byMap.get(a).startedAt)||a.localeCompare(b)).slice(0,10);
  teams[panda]={externalTeamId,name,matchIds};
 }
 const label=[stage.league,stage.edition,stage.name].filter(Boolean).join(' · ');
 return {proposal:{label,leagueId,reviewedAt,evidenceSha256:evidenceSha,teams},accepted,unresolved,
  missingTeams:stage.teams.filter(t=>!teams[t])};
}

// Serialize concurrent publishers. A different revision of an existing stage requires explicit review.
export async function publishStage(file,stageId,proposal){
 assert(id(stageId)&&Object.keys(proposal.teams).length,'No proved team links');
 const lock=new URL(file.href+'.lock'),tmp=new URL(file.href+'.'+randomUUID()+'.tmp');
 const handle=await open(lock,'wx');
 try{
  const before=await readFile(file,'utf8'),registry=JSON.parse(before);
  if(registry[stageId]){
   assert.deepEqual(registry[stageId],proposal,'Stage already has another revision');
   return 'unchanged';
  }
  const entry=JSON.stringify({[stageId]:proposal},null,2).trim().slice(1,-1).trimEnd();
  const next=before.trimEnd().slice(0,-1).trimEnd()+(Object.keys(registry).length?',':'')+entry+'\n}\n';
  assert.deepEqual(JSON.parse(next),{...registry,[stageId]:proposal});
  await writeFile(tmp,next,{flag:'wx'});
  await rename(tmp,file);
  return 'added';
 }finally{
  try{await unlink(tmp).catch(err=>{if(err.code!=='ENOENT')throw err;});}
  finally{await handle.close();await unlink(lock);}
 }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const [annualFile,captureFile,expected,action,...extra]=process.argv.slice(2);
 assert(digest(expected)&&!extra.length&&['preview','publish'].includes(action),
  'Usage: project-stage-organizations.mjs ANNUAL.json EVIDENCE.json SHA256 preview|publish');
 const [a,e]=await Promise.all([readFile(annualFile),readFile(captureFile)]);
 assert.equal(sha(e),expected,'Evidence checksum mismatch');
 const evidence=JSON.parse(e);
 const result=projectStage(evidence,JSON.parse(a),sha(a),expected);
 const status=action==='publish'?await publishStage(registryPath,evidence.stage.id,result.proposal):'preview';
 console.log(JSON.stringify({status,...result},null,2));
}
