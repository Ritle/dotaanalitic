import {createHash} from 'node:crypto';
import {summarizeHistory} from './account-coverage-history.mjs';
import {CatalogIdSchema,Steam32Schema} from '../../packages/contracts/dist/index.js';
import {CatalogueObservationSchema,ProPlayersSchema,discoveryQuery} from '../../packages/ingestion/dist/index.js';

const hash=text=>createHash('sha256').update(text).digest('hex');
const keys=names=>new Set(names.filter(n=>typeof n==='string').map(discoveryQuery).filter(Boolean));

// A registry row verifies only the numeric Steam pair. It never binds a PandaScore ID.
export function registryHints(input,now){
  const {rawBody,source}=CatalogueObservationSchema.parse(input);
  const age=Date.parse(now)-Date.parse(source.fetchedAt);
  if(source.endpoint!=='/proPlayers'||hash(rawBody)!==source.payloadSha256||
    !Number.isFinite(age)||age<0||age>=3600000)throw Error('invalid_registry');
  return ProPlayersSchema.parse(JSON.parse(rawBody)).flatMap(p=>
    p.steamid&&BigInt(p.steamid)===76561197960265728n+BigInt(p.account_id)
      ?[{account:p.account_id,names:[p.name,p.personaname]}]:[]);
}

export function sharedHints(snapshot){
  return snapshot.players.flatMap(p=>{
    if(p.observations.some(o=>o.identityStatus==='conflict'))return [];
    const names=p.observations.filter(o=>o.identityStatus==='verified').flatMap(o=>[o.nickname,...o.aliases]);
    return names.length?[{account:p.accountId,names}]:[];
  });
}

// Compare all sources before counting a single suggestion. Do not select the
// first matching alias or resolve a tie by team, role, number of maps or rank.
export function coverageInventory(rows,sources,reserved=[]){
  const teams=new Set(),missing=new Map(),claimed=new Map(),links=new Map();
  const taken=new Set(reserved.map(account=>Steam32Schema.parse(account)));
  let slots=0;
  for(const row of rows){
    const key=CatalogIdSchema.parse(row.stage)+':'+CatalogIdSchema.parse(row.team);
    if(teams.has(key)||row.players.length!==5||new Set(row.players.map(p=>p.id)).size!==5)
      throw Error('invalid_five');
    teams.add(key);
    for(const p of row.players){
      CatalogIdSchema.parse(p.id);
      if((p.name!==null&&typeof p.name!=='string')||
        !Number.isSafeInteger(p.links)||p.links<0||(p.links===1?p.account===null:p.account!==null))
        throw Error('invalid_link');
      const state=p.links+':'+p.account;
      if(links.has(p.id)&&links.get(p.id)!==state)throw Error('inconsistent_link');
      links.set(p.id,state);
      if(p.links===1){
        const id=Steam32Schema.parse(p.account);
        if(!claimed.has(id))claimed.set(id,new Set());
        claimed.get(id).add(p.id);
      }
      if(p.links!==0)continue;
      slots++;
      if(!missing.has(p.id))missing.set(p.id,{names:new Set(),accounts:new Set()});
      if(p.name!==null&&discoveryQuery(p.name))missing.get(p.id).names.add(discoveryQuery(p.name));
    }
  }
  const bySource={};
  for(const [source,profiles] of Object.entries(sources)){
    const index=new Map();
    for(const profile of profiles){
      const account=Steam32Schema.parse(profile.account);
      for(const name of keys(profile.names)){
        if(!index.has(name))index.set(name,new Set());
        index.get(name).add(account);
      }
    }
    let matched=0,single=0;
    for(const entry of missing.values()){
      const found=new Set();
      for(const name of entry.names)for(const id of index.get(name)??[])found.add(id);
      if(found.size)matched++;
      if(found.size===1)single++;
      for(const id of found)entry.accounts.add(id);
    }
    bySource[source]={matched,single};
  }
  for(const [id,entry] of missing){
    for(const account of entry.accounts){
      if(!claimed.has(account))claimed.set(account,new Set());
      claimed.get(account).add(id);
    }
  }
  return {teams,slots,missing,taken,claimed,bySource};
}

export function coverage(rows,sources,reserved=[],lookups,history){
  return summarizeCoverage(rows,coverageInventory(rows,sources,reserved),lookups,history);
}

export function summarizeCoverage(rows,{teams,slots,missing,taken,claimed,bySource},lookups,history){
  const suggestions=new Map();
  let none=0,ambiguous=0,collision=0;
  for(const [id,entry] of missing){
    if(!entry.accounts.size){none++;continue;}
    if(entry.accounts.size>1||entry.names.size!==1){ambiguous++;continue;}
    const [account]=entry.accounts;
    if(taken.has(account)||claimed.get(account).size!==1){collision++;continue;}
    suggestions.set(id,account);
  }
  let allSuggested=0,singleSlots=0;
  for(const row of rows){
    const accounts=row.players.map(p=>p.links===0?suggestions.get(p.id):p.account);
    singleSlots+=row.players.filter(p=>p.links===0&&suggestions.has(p.id)).length;
    if(row.players.some(p=>p.links===0)&&accounts.every(Boolean)&&new Set(accounts).size===5)allSuggested++;
  }
  const search=lookups&&compareSearch(missing,suggestions,lookups);
  const recentMaps=history&&summarizeHistory(rows,missing,history,claimed,taken,lookups);
  return {teams:teams.size,missingSlots:slots,uniqueMissing:missing.size,bySource,
    single:suggestions.size,ambiguous,collision,none,singleSlots,allSuggested,
    ...(search?{search}:{}),
    ...(recentMaps?{recentMaps}:{}),
    policy:'exact_names_review_only',automaticLinks:0};
}

// Count each provider ID once. Compare the search step before any recent-map hints.
function compareSearch(missing,suggestions,lookups){
  const result={checked:0,singleFound:0,singleMissed:0,hiddenAlternatives:0,
    partialAlternatives:0,otherMatches:0,exactPrefill:0,exactNeedsProfile:0};
  for(const [id,entry] of missing){
    if(entry.names.size!==1)continue;
    const items=lookups.get(id);
    if(!items)throw Error('missing_lookup');
    const found=new Set(items.map(item=>Steam32Schema.parse(item.id)));
    result.checked++;
    if(suggestions.has(id)){
      if(!found.has(suggestions.get(id))){result.singleMissed++;continue;}
      result.singleFound++;
      if(items.length===1){
        if(items[0].discovery)result.exactNeedsProfile++;
        else result.exactPrefill++;
      }
    }else if(entry.accounts.size>1){
      const overlap=[...entry.accounts].filter(account=>found.has(account)).length;
      if(found.size===1&&overlap===1)result.hiddenAlternatives++;
      else if(overlap<entry.accounts.size)result.partialAlternatives++;
    }else if(!entry.accounts.size&&found.size)result.otherMatches++;
  }
  return result;
}
