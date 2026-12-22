import {createHash} from 'node:crypto';
import {sql} from '../../packages/db/dist/index.js';
import {discoveryCandidates,discoveryKey,discoveryQuery,PlayerSearchRowsSchema} from '../../packages/ingestion/dist/index.js';
import {recentMapNameCandidates,rosterNameCandidates} from '../../apps/api/dist/modules/upcoming/roster-name-candidates.js';

const limit=8;
const archiveLimit=100;

// A Steam32 observed in a slot is evidence about the account only. Do not
// expand to other accounts of a player, or require an existing catalogue link.
export async function localProAccounts(db,accounts){
  const rows=await localProRows(db,accounts,sql`DISTINCT p.source_account_id::text AS account`);
  return new Set(rows.map(r=>r.account));
}

export async function localProSlots(db,accounts){
  return localProRows(db,accounts,sql`p.source_account_id::text AS account,m.id::text AS map,p.player_slot AS slot`);
}

async function localProRows(db,accounts,columns){
  if(!accounts.length)return [];
  const result=await sql`
    SELECT ${columns}
    FROM match_players p JOIN matches m ON m.id=p.match_id
    WHERE p.source_account_id=ANY(${accounts}::bigint[])
      AND m.is_pro IS TRUE AND m.ingest_state<>'conflict'
      AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
      AND m.started_at<now() AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
      AND ((p.side='radiant' AND p.player_slot BETWEEN 0 AND 4 AND (p.team_id IS NULL OR p.team_id=m.radiant_team_id))
        OR (p.side='dire' AND p.player_slot BETWEEN 128 AND 132 AND (p.team_id IS NULL OR p.team_id=m.dire_team_id)))
      AND NOT EXISTS (SELECT FROM match_players other WHERE other.match_id=p.match_id
        AND other.player_slot<>p.player_slot AND (other.source_account_id=p.source_account_id OR other.player_id=p.player_id))
  `.execute(db);
  return result.rows;
}

export function searchSelection(rows,missing,{lookups,history}){
  const skip=new Set(),owners=new Map();
  for(const row of rows){
    for(const p of row.players){
      const name=discoveryQuery(p.name??'');
      if(!owners.has(name))owners.set(name,new Set());
      owners.get(name).add(p.id);
      if(!missing.has(p.id))continue;
      if(lookups.get(p.id)?.length||recentMapNameCandidates(history.get(row.stage+':'+row.team).accounts,name).length)
        skip.add(p.id);
    }
  }
  const eligible=[];
  let withoutHints=0;
  for(const [id,entry] of missing){
    if(entry.accounts.size||skip.has(id))continue;
    withoutHints++;
    if(entry.names.size!==1)continue;
    const [name]=entry.names;
    if(owners.get(name).size!==1||name.length<2||name.length>200||!/[\p{L}\p{N}]/u.test(name)||
       /:\/\/|[\p{C}@]/u.test(name))continue;
    eligible.push({name,order:createHash('sha256').update('search-v1:'+id).digest('hex')});
  }
  eligible.sort((a,b)=>a.order.localeCompare(b.order));
  return {withoutHints,queries:eligible.map(r=>r.name)};
}

function inspect(observation,query){
  // Validate source endpoint, digest and schema through the production adapter
  // before measuring exact alternatives beyond its first 25 accounts.
  const visible=rosterNameCandidates(discoveryCandidates(observation,query),query);
  const {fetchedAt,payloadSha256}=observation.source;
  const all=PlayerSearchRowsSchema.parse(JSON.parse(observation.rawBody));
  const exact=new Set(all.filter(r=>discoveryQuery(r.personaname??'')===query).map(r=>r.account_id));
  const shown=new Set(visible.map(c=>c.id));
  const returned=new Set(all.map(r=>r.account_id));
  return {exact,shown,returned,fetchedAt,payloadSha256};
}

function metrics(results,pro,claimed,taken){
  const counts=new Map();
  for(const r of results)for(const id of new Set([...r.shown,...r.exact]))counts.set(id,(counts.get(id)??0)+1);
  const exact={none:0,single:0,multiple:0,withPro:0,onlyOneWithPro:0,occupiedOrRepeated:0};
  let hiddenExact=0,hiddenPro=0,variantOnly=0,visibleWithPro=0,reviewable=0;
  let falseSingle=0,allExactHidden=0,exactAccounts=0,visibleExactAccounts=0;
  for(const r of results){
    const hits=[...r.exact],played=hits.filter(id=>pro.has(id));
    const shown=hits.filter(id=>r.shown.has(id)).length;
    exactAccounts+=hits.length;
    visibleExactAccounts+=shown;
    if(hits.length>1&&r.shown.size===1&&shown===1)falseSingle++;
    if(hits.length&&shown===0)allExactHidden++;
    exact[hits.length===0?'none':hits.length===1?'single':'multiple']++;
    if(played.length)exact.withPro++;
    if(played.length===1)exact.onlyOneWithPro++;
    const occupied=id=>taken.has(id)||claimed.has(id)||counts.get(id)>1;
    if(hits.some(occupied))exact.occupiedOrRepeated++;
    if(hits.length===1&&played.length===1&&!occupied(hits[0]))reviewable++;
    if(hits.some(id=>!r.shown.has(id)))hiddenExact++;
    if(played.some(id=>!r.shown.has(id)))hiddenPro++;
    if(!hits.length&&r.shown.size)variantOnly++;
    if([...r.shown].some(id=>pro.has(id)))visibleWithPro++;
  }
  const returned=new Set(results.flatMap(r=>[...r.returned]));
  return {checked:results.length,empty:results.filter(r=>!r.returned.size).length,
    distinctAccounts:returned.size,distinctWithPro:[...returned].filter(id=>pro.has(id)).length,
    exact,exactAccounts,visibleExactAccounts,hiddenExact,allExactHidden,
    falseSingle,hiddenPro,variantOnly,visibleWithPro,reviewable};
}

// Only this explicit sample may request missing observations. Freeze the
// selection before I/O, never replace a failed query with a ninth name.
export async function searchSampleReport({withoutHints,queries},{claimed,taken},load,readPro){
  const selected=queries.slice(0,limit);
  const results=[];
  let failure=null;
  for(const name of selected){
    try{
      const observation=await load(discoveryKey(name),name);
      const result=inspect(observation,name);
      if(Date.now()-Date.parse(result.fetchedAt)>=3600000)throw Error('expired_search');
      results.push(result);
    }catch{
      failure='source_unavailable';
      break;
    }
  }
  const ids=new Set(results.flatMap(r=>[...r.returned]));
  const pro=ids.size?await readPro([...ids]):new Set();
  return {policy:'search-v1',withoutHints,eligible:queries.length,selected:selected.length,
    failure,deferred:selected.length-results.length-Number(!!failure),
    checkedAt:new Date().toISOString(),current:metrics(results,pro,claimed,taken),
    observations:results.map(({fetchedAt,payloadSha256})=>({fetchedAt,payloadSha256}))};
}

// No network client or query strings leave this diagnostic. Validate the cache
// key independently of the endpoint and never promote expired responses.
export async function cachedSearchReport({withoutHints,queries},{claimed,taken},stored,readPro,now){
  const keys=new Set(queries.map(discoveryKey));
  const selected=new Set(queries.slice(0,limit).map(discoveryKey));
  const fresh=[],archive=[];
  let invalid=0,staleMatches=0,sampleCached=0;
  for(const row of stored){
    try{
      const endpoint=row.observation.source.endpoint;
      const query=decodeURIComponent(endpoint.slice('/search?q='.length));
      if(!query||discoveryKey(query)!==row.source_key)throw Error('invalid_cache_key');
      const result=inspect(row.observation,query);
      const age=Date.parse(now)-Date.parse(result.fetchedAt);
      if(!Number.isFinite(age)||age<0)throw Error('invalid_search_time');
      if(!row.fresh||age>=3600000){
        if(keys.has(row.source_key))staleMatches++;
        if(archive.length<archiveLimit)archive.push(result);
      }else if(keys.has(row.source_key)){
        fresh.push(result);
        if(selected.has(row.source_key))sampleCached++;
      }
    }catch{invalid++;}
  }
  const combined=[...fresh,...archive];
  const ids=new Set(combined.flatMap(r=>[...r.returned]));
  const pro=ids.size?await readPro([...ids]):new Set();
  const times=archive.map(r=>r.fetchedAt).sort();
  const {reviewable,exact,...previous}=metrics(archive,pro,new Set(),new Set());
  const {occupiedOrRepeated,...archiveExact}=exact;
  return {policy:'cache-only-v1',withoutHints,eligible:keys.size,selected:selected.size,sampleCached,
    staleMatches,invalid,checkedAt:now,current:metrics(fresh,pro,claimed,taken),
    archive:{...previous,exact:archiveExact,limit:archiveLimit,oldest:times[0]??null,newest:times.at(-1)??null},
    observations:combined.map(({fetchedAt,payloadSha256})=>({fetchedAt,payloadSha256}))};
}

export async function readSearchCache(tx,rows,inventory,local){
  const plan=searchSelection(rows,inventory.missing,local);
  const keys=plan.queries.map(discoveryKey);
  const {rows:stored}=await sql`SELECT source_key,observation,expires_at>now() AS fresh
    FROM roster_catalogue_cache WHERE source_key LIKE 'search:%' AND observation IS NOT NULL
      AND (source_key=ANY(${keys}::text[]) OR source_key IN (
        SELECT source_key FROM roster_catalogue_cache WHERE source_key LIKE 'search:%'
          AND observation IS NOT NULL AND expires_at<=now() ORDER BY expires_at DESC,source_key LIMIT ${archiveLimit}
      )) ORDER BY expires_at DESC,source_key`.execute(tx);
  return cachedSearchReport(plan,inventory,stored,ids=>localProAccounts(tx,ids),new Date().toISOString());
}
