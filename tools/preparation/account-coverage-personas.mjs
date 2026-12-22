import {catalogueMapOrganizations,discoveryQuery} from '../../packages/ingestion/dist/index.js';
import {sql} from '../../packages/db/dist/index.js';

export const maxLookups=10;

// Prefer fresh local maps, then cover as many remaining IDs as possible per request.
// An ID is sampled at most once, even when the response lacks a display name.
export function personaPlan(lookup,stored,cached){
  const remaining=new Set(),options=new Map(),plan=[];
  for(const [id,slots] of lookup){
    if(stored.has(id))continue;
    remaining.add(id);
    for(const {map,side} of slots){
      const option=options.get(map.mapId)??{map,accounts:new Map(),cached:cached.has(map.mapId)};
      option.accounts.set(id,side);
      options.set(map.mapId,option);
    }
  }
  let requests=0;
  while(remaining.size){
    const choices=[...options.values()].map(o=>({...o,
      accounts:new Map([...o.accounts].filter(([id])=>remaining.has(id)))})).filter(o=>o.accounts.size);
    choices.sort((a,b)=>Number(b.cached)-Number(a.cached)||b.accounts.size-a.accounts.size||
      b.map.startedAt.localeCompare(a.map.startedAt)||a.map.mapId.localeCompare(b.map.mapId));
    const choice=choices[0];
    if(!choice||(!choice.cached&&requests>=maxLookups))break;
    if(!choice.cached)requests++;
    plan.push(choice);
    for(const id of choice.accounts.keys())remaining.delete(id);
  }
  return {plan,requests,deferred:remaining.size};
}

export async function planFromCache(db,lookup){
  const keys=new Set();
  for(const [id,slots] of lookup){
    keys.add('player:'+id);
    for(const {map} of slots)keys.add('map:'+map.mapId);
  }
  const {rows}=await sql`SELECT source_key, expires_at>now() AS fresh FROM roster_catalogue_cache
    WHERE source_key=ANY(${[...keys]}::text[]) AND observation IS NOT NULL`.execute(db);
  const stored=new Set(),cached=new Set();
  for(const {source_key,fresh} of rows){
    const [kind,id]=source_key.split(':');
    if(kind==='player')stored.add(id);
    else if(fresh)cached.add(id);
  }
  return personaPlan(lookup,stored,cached);
}

function confirmedSide(expected,actual){
  return expected.externalTeamId&&actual?.externalTeamId===expected.externalTeamId&&
    expected.players?.length===5&&actual.players?.length===5&&
    expected.players.every(p=>actual.players.some(q=>q.accountId===p.accountId));
}

// Match against the spellings on the applications where the account repeated.
// Even a unique exact hit is only a review hint. Never persist an identity here.
export async function checkPersonas({lookup,details,unresolved},{plan,requests,deferred},read,live){
  const conflicts=new Set(details.filter(p=>p.overlap||p.names.size!==1).map(p=>p.id));
  const evidence=[],sources=[],hits=new Map();
  let missingSide=0,blank=0,notRead=0,failed=false;
  for(const {map,accounts,cached} of plan){
    if(failed||(!cached&&!live)){notRead+=accounts.size;continue;}
    let result;
    try{
      result=catalogueMapOrganizations(await read(map.mapId),map.mapId,true);
      if(result.status!=='ready'||result.startedAt!==map.startedAt)throw Error('map_changed');
    }catch{failed=true;notRead+=accounts.size;continue;}
    sources.push(result.source);
    for(const [account,side] of accounts){
      const actual=result.sides.find(s=>s.side===side.side);
      if(!confirmedSide(side,actual)){missingSide++;continue;}
      const persona=actual.players.find(p=>p.accountId===account).persona;
      const key=discoveryQuery(persona??'');
      if(!key){blank++;continue;}
      const players=new Set();
      for(const {row} of lookup.get(account))for(const p of row.players){
        if(p.links===0&&unresolved.has(p.id)&&discoveryQuery(p.name??'')===key)players.add(p.id);
      }
      for(const id of players){
        if(!hits.has(id))hits.set(id,new Set());
        hits.get(id).add(account);
      }
      evidence.push({account,persona,mapId:map.mapId,players});
    }
  }
  const matched=evidence.filter(e=>e.players.size);
  const summary={eligible:lookup.size,selected:plan.reduce((n,p)=>n+p.accounts.size,0)+deferred,
    plannedRequests:requests,cachedMaps:plan.length-requests,deferred,notRead,failed,sources,
    missingSide,blank,named:evidence.length,matchingAccounts:matched.length,matchingPlayers:hits.size,
    ambiguousPlayers:[...hits].filter(([id,accounts])=>conflicts.has(id)||accounts.size>1||
      matched.some(e=>e.players.has(id)&&e.players.size>1)).length};
  return {summary,evidence};
}
