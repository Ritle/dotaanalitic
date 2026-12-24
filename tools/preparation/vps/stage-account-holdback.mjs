// Diagnostic only. Control labels come from saved bindings. No new links or grants.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {json} from 'node:stream/consumers';
import {pathToFileURL} from 'node:url';
import {ReviewableRostersSchema,RosterCatalogueBindingSchema} from '../../../packages/contracts/dist/index.js';
import {parseReviewList,teamLabel,steamNameKey} from '../../../apps/api/dist/modules/upcoming/tournament-map-receipt.js';
import {matchRegisteredFive} from '../../../apps/api/dist/modules/upcoming/stage-account-proof.js';

const iso=time=>new Date(time).toISOString();
const sha=body=>createHash('sha256').update(body).digest('hex');

export function holdback(row){
  const {stage,team,receipt}=row;
  const at=iso(row.checked_at);
  assert([stage,team,receipt].every(id=>typeof id==='string'&&/^[1-9]\d*$/.test(id)));
  assert(sha(row.roster)===row.roster_digest);
  const {data,source}=ReviewableRostersSchema.parse(JSON.parse(row.roster));
  assert(source.endpoint==='/tournaments/'+stage+'/rosters'&&source.fetchedAt===iso(row.fetched_at));
  const age=Date.parse(at)-Date.parse(source.fetchedAt);
  assert(age>=0&&age<300000);
  const list=parseReviewList({...row,checked:new Date(row.checked)},stage);
  const elapsed=Date.parse(at)-Date.parse(list.checkedAt);
  assert(!('grid' in list)&&elapsed>=0&&elapsed<21600000);
  const entry=data.find(t=>t.providerTeamId===team);
  assert(entry?.players.length===5);
  const saved=RosterCatalogueBindingSchema.shape.players.parse(row.players);
  assert(saved.every(p=>p.identityStatus==='verified'&&entry.players.some(q=>q.providerPlayerId===p.providerPlayerId)));
  for(const key of ['providerPlayerId','playerId','accountId'])assert(new Set(saved.map(p=>p[key])).size===5);
  const five=saved.map(({providerPlayerId,accountId,playerId})=>({providerPlayerId,accountId,playerId}));
  const sides=list.maps.filter(m=>m.status==='ready'&&Date.parse(m.startedAt)>=Date.parse(at)-30*86400000)
    .flatMap(m=>m.sides.filter(s=>teamLabel(s.name)===teamLabel(entry.name))
      .map(s=>({day:m.startedAt.slice(0,10),players:s.players??[]})));
  const exact=sides.filter(s=>s.players.length===5&&five.every(a=>s.players.some(p=>p.accountId===a.accountId)));
  const names=entry.players.map(p=>{
    const account=five.find(a=>a.providerPlayerId===p.providerPlayerId).accountId;
    const observed=exact.map(s=>steamNameKey(s.players.find(q=>q.accountId===account).name??''));
    if(!observed.some(Boolean))return 'absent';
    if(observed.some(name=>name&&name!==steamNameKey(p.name)))return 'different';
    return observed.includes('')?'partial':'stable';
  });
  const nameCoverage=exact.length?Object.fromEntries(['stable','absent','partial','different']
    .map(kind=>[kind,names.filter(n=>n===kind).length])):null;
  const groups=[4,3].map(known=>{
    const counts={known,exact:0,wrong:0,abstained:0};
    for(let mask=1;mask<32;mask++){
      const anchors=five.filter((_,i)=>!(mask&(1<<i)));
      if(anchors.length!==known)continue;
      const hidden=five.filter(p=>!anchors.includes(p));
      const match=matchRegisteredFive(data,team,anchors,list,at);
      if(!match)counts.abstained++;
      else if(match.accounts.length===hidden.length&&hidden.every(h=>match.accounts.some(p=>
        p.providerPlayerId===h.providerPlayerId&&p.accountId===h.accountId)))counts.exact++;
      else counts.wrong++;
    }
    return counts;
  });
  return {stage,team,name:entry.name,receipt,revision:row.revision,at,fetchedAt:source.fetchedAt,
    rosterSha256:row.roster_digest,mapSha256:row.digest,mapCheckedAt:list.checkedAt,
    teamSides:sides.length,exactFive:exact.length,exactFiveDays:new Set(exact.map(s=>s.day)).size,nameCoverage,groups};
}

export function summarize(input){
  const seen=new Set();
  const controls=input.controls.map(row=>{
    const key=row.stage+'/'+row.team;
    assert(!seen.has(key)&&Date.parse(row.checked_at)<=Date.parse(input.observedAt));
    seen.add(key);
    return holdback(row);
  });
  return {observedAt:iso(input.observedAt),controls};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{console.log(JSON.stringify(summarize(await json(process.stdin)),null,2));}
  catch{console.error('Invalid control roster, binding or map list.');process.exitCode=1;}
}
