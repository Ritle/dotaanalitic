import {discoveryQuery} from '../../packages/ingestion/dist/index.js';
import {reviewLists,teamLabel} from './account-coverage-maps.mjs';

const key=name=>discoveryQuery(name??'');
const coverageOrder=['noMaps','noTeam','ambiguousTeam','noSlots','noNames','named'];
const add=(index,id,value)=>{
  if(!index.has(id))index.set(id,new Set());
  index.get(id).add(value);
};

// A stage can share a league list with another stage. Search only the lists
// attached to the player's own applications and count each map just once.
function indexMaps(lists,profiles){
  const seen=new Map(),index=new Map(),catalogue=new Map(),namedAccounts=new Set(),extraNames=new Set();
  for(const p of profiles)for(const nick of p.names)if(key(nick))add(catalogue,p.account,key(nick));
  let slots=0,namedSlots=0,proNames=0,personas=0;
  for(const [stage,maps] of lists){
    const byName=new Map(),byTeam=new Map();
    for(const map of maps){
      const fingerprint=JSON.stringify(map.sides);
      if(seen.has(map.mapId)&&seen.get(map.mapId)!==fingerprint)throw Error('conflicting_map_sides');
      const first=!seen.has(map.mapId);
      seen.set(map.mapId,fingerprint);
      for(const side of map.sides){
        const label=teamLabel(side.name);
        if(label&&!byTeam.has(label))byTeam.set(label,{ids:new Set(),slots:[]});
        const team=byTeam.get(label);
        team?.ids.add(side.externalTeamId);
        for(const p of side.players??[]){
          const name=key(p.name),persona=key(p.persona);
          const slot={mapId:map.mapId,map,side,account:p.accountId,teamId:side.externalTeamId,label,named:!!(name||persona)};
          if(first){
            slots++;
            namedSlots+=Number(slot.named);
            proNames+=Number(!!name);
            personas+=Number(!!persona);
          }
          team?.slots.push(slot);
          for(const nick of new Set([name,persona].filter(Boolean))){
            add(byName,nick,slot);
            namedAccounts.add(p.accountId);
            if(!catalogue.get(p.accountId)?.has(nick))extraNames.add(p.accountId);
          }
        }
      }
    }
    index.set(stage,{byName,byTeam,hasMaps:maps.length>0});
  }
  return {index,stats:{slots,namedSlots,proNames,personas,namedAccounts:namedAccounts.size,
    accountsWithAdditionalNames:extraNames.size}};
}

export function mapNameEvidence(rows,{missing,claimed,taken},maps,now,{localClaims=[],profiles=[]}={}){
  const {lists,reviewed,sources}=reviewLists(rows,maps,now);
  const {index,stats}=indexMaps(lists,profiles);
  const people=new Map(),claims=new Map(),occupied=new Set(taken);
  const teamSlots=new Map();
  const linked=new Set(localClaims.map(c=>c.id));
  for(const c of localClaims)occupied.add(c.account);
  for(const [id,p] of missing){
    people.set(id,{id,catalogue:p.accounts,names:p.names,found:new Map(),sameTeam:new Set(),
      coverage:'noMaps',overlap:false,applications:0});
  }
  for(const row of rows){
    const label=teamLabel(row.teamName),league=index.get(row.stage),team=league?.byTeam.get(label);
    const coverage=!league?.hasMaps?'noMaps':!team?'noTeam':team.ids.size>1?'ambiguousTeam':
      !team.slots.length?'noSlots':team.slots.some(s=>s.named)?'named':'noNames';
    for(const p of row.players){
      if(p.links!==0){if(p.account)occupied.add(p.account);continue;}
      const person=people.get(p.id);
      person.applications++;
      person.overlap||=p.overlap===true;
      if(!person.catalogue.size&&team?.ids.size===1)teamSlots.set(row,team.slots);
      if(coverageOrder.indexOf(coverage)>coverageOrder.indexOf(person.coverage))person.coverage=coverage;
      // Do not carry a different application's spelling into this league.
      for(const slot of league?.byName.get(key(p.name))??[]){
        add(person.found,slot.account,slot.mapId);
        add(claims,slot.account,p.id);
        if(slot.label===label&&team?.ids.size===1&&team.ids.has(slot.teamId))person.sameTeam.add(slot.account);
      }
    }
  }
  const details=[],control={players:0,matched:0,sameAccount:0};
  for(const person of people.values()){
    const {id,found,names,catalogue,overlap}=person;
    if(catalogue.size){
      control.players++;
      if(found.size)control.matched++;
      if([...found.keys()].some(a=>catalogue.has(a)))control.sameAccount++;
      continue;
    }
    const [account]=found.keys();
    const status=!account?'none':found.size>1||names.size!==1?'ambiguous':
      occupied.has(account)||linked.has(id)?'occupied':
      overlap||claims.get(account).size>1||claimed.has(account)?'ambiguous':'free';
    details.push({...person,status});
  }
  // This pool identifies accounts worth looking up, never the player to assign.
  const pool=new Map(),lookup=new Map();
  const unresolved=new Set(details.filter(p=>p.status==='none'&&p.names.size&&!linked.has(p.id)).map(p=>p.id));
  for(const [row,slots] of teamSlots){
    const appearances=new Map();
    for(const slot of slots){
      const {account,mapId}=slot;
      if(occupied.has(account)||claimed.has(account)||claims.has(account))continue;
      add(appearances,account,mapId);
      const entry=pool.get(account)??{named:false,repeated:false};
      entry.named||=slot.named;
      entry.repeated||=appearances.get(account).size>=2;
      pool.set(account,entry);
    }
    if(!row.players.some(p=>unresolved.has(p.id)&&key(p.name)))continue;
    for(const slot of slots){
      if((appearances.get(slot.account)?.size??0)<2||!slot.teamId||slot.map.source.provider!=='opendota')continue;
      add(lookup,slot.account,{row,map:slot.map,side:slot.side});
    }
  }
  const repeated=[...pool.values()].filter(p=>p.repeated);
  return {details,lookup,unresolved,control,sources,reviewedMaps:reviewed.size,...stats,
    unclaimed:{accounts:pool.size,repeated:repeated.length,repeatedUnnamed:repeated.filter(p=>!p.named).length}};
}

// No nicknames, Steam32s, player IDs or individual map references on stdout.
export function summarizeMapNames({details,lookup,unresolved,...metadata}){
  const summary={...metadata,players:details.length,applications:0,
    free:0,occupied:0,ambiguous:0,none:0,freeSameTeam:0,freeOtherTeam:0,
    coverage:Object.fromEntries(coverageOrder.map(status=>[status,0]))};
  for(const p of details){
    summary.applications+=p.applications;
    summary[p.status]++;
    summary.coverage[p.coverage]++;
    if(p.status==='free')summary[p.sameTeam.size?'freeSameTeam':'freeOtherTeam']++;
  }
  return summary;
}
