import {PlayerCatalogueRepository,RosterCatalogueRepository,sql} from '../../packages/db/dist/index.js';
import {recentMapNameCandidates} from '../../apps/api/dist/modules/upcoming/roster-name-candidates.js';
import {discoveryQuery,TeamDirectorySchema,catalogueDirectoryCandidates} from '../../packages/ingestion/dist/index.js';

// Organization names and tags are discovery hints only. Never feed their IDs
// back into historyAccounts until a binding has been established.
export function organizationIndex(directory,shared,local){
  catalogueDirectoryCandidates(directory,''); // verify endpoint, observation time and digest
  const teams=TeamDirectorySchema.parse(JSON.parse(directory.rawBody));
  const names=new Map(),tags=new Map(),recent=new Set();
  const add=(index,label,id)=>{
    const key=discoveryQuery(label??'');
    if(!key)return;
    if(!index.has(key))index.set(key,new Set());
    index.get(key).add(id);
  };
  const cutoff=Date.parse(directory.source.fetchedAt);
  for(const t of teams){
    add(names,t.name,t.team_id);
    add(tags,t.tag,t.team_id);
    const age=cutoff-t.last_match_time*1000;
    if(age>=0&&age<=45*86400000)recent.add(t.team_id);
  }
  for(const t of shared.teams){
    if(t.provider!=='opendota')continue;
    for(const o of t.observations){
      add(names,o.name,t.teamId);
      add(tags,o.tag,t.teamId);
    }
  }
  for(const t of local){
    add(names,t.name,t.opendota_team_id);
    add(tags,t.tag,t.opendota_team_id);
  }
  return {names,tags,recent};
}

export function organizationMatch(index,name,rejected){
  const key=discoveryQuery(name??'');
  const matches=map=>[...(map.get(key)??[])].filter(id=>!rejected.includes(id));
  const names=matches(index.names),tags=matches(index.tags);
  const ids=new Set([...names,...tags]);
  if(!ids.size)return 'absent';
  if(ids.size>1)return 'ambiguous';
  if(!names.length)return 'tagOnly';
  return index.recent.has(names[0])?'oneRecentName':'oneOtherName';
}

// Use the same organization priority as prepareTournamentTeam without calling
// the handler. That handler is allowed to save previously confirmed lineups.
export async function readRecentHistory(tx,rows,directory,shared){
  const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
  if(owners.length!==1)throw Error('missing_owner');
  const owner=owners[0].id;
  const repo=new RosterCatalogueRepository(tx),local=new PlayerCatalogueRepository(tx);
  const index=directory?organizationIndex(directory,shared,
    (await sql`SELECT opendota_team_id,name,tag FROM teams WHERE opendota_team_id IS NOT NULL`.execute(tx)).rows):null;
  const history=new Map();
  for(const row of rows){
    if(!Number.isSafeInteger(row.rosterSize)||row.rosterSize<5||
       (row.teamName!==null&&typeof row.teamName!=='string')||
       row.players.some(p=>typeof p.overlap!=='boolean'))throw Error('missing_team_context');
    const stage=await repo.stageHistoryOrganization(owner,row.stage,row.team);
    const confirmed=await repo.historyOrganization(owner,row.team);
    const binding=await repo.latestSelection(owner,row.team,row.stage)??await repo.latestSelection(owner,row.team);
    const explicit=binding?.source.team;
    const external=stage?.externalTeamId??confirmed?.externalTeamId??
      (explicit?.provider==='opendota'?explicit.externalTeamId:null);
    const rejected=external?[]:await repo.rejectedHistoryOrganizations(owner,row.team);
    const links=[];
    for(const player of row.players){
      if(player.links!==1)continue;
      const {rows:current}=await local.link(owner,player.id);
      if(current.length!==1||current[0].accountId!==player.account)continue;
      const [card]=await local.cards([current[0].playerId]);
      if(card?.id===player.account)links.push({accountId:card.id,localPlayerId:card.localPlayerId,overlap:player.overlap});
    }
    const candidate=!external&&row.rosterSize===5&&!links.some(p=>p.overlap)?
      await local.tournamentHistoryCandidate(row.teamName,links,rejected):null;
    const team=candidate??await local.resolveHistoryTeam(external,row.teamName,[],rejected);
    const accounts=await local.historyAccounts(team);
    const basis=external?'confirmed':candidate?'sharedPlayers':team?'name':'unresolved';
    let status='available';
    if(!team)status='noOrganization';
    else if(!accounts.length){
      const [count]=(await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE started_at>=now()-interval '45 days')::int AS recent
        FROM matches WHERE ${team.id} IN (radiant_team_id,dire_team_id)
        AND is_pro IS TRUE AND ingest_state<>'conflict' AND radiant_win IS NOT NULL AND duration_seconds>0
        AND started_at<now() AND started_at+make_interval(secs=>duration_seconds)<=now()
        AND ${team.matchIds?sql`id=ANY(${team.matchIds}::bigint[])`:sql`true`}`.execute(tx)).rows;
      status=count.recent?'noVerifiedAccounts':count.total?'olderOnly':'noMaps';
    }
    const discovery=index&&!team?organizationMatch(index,row.teamName,rejected):undefined;
    history.set(row.stage+':'+row.team,{basis,status,accounts,discovery});
  }
  return history;
}

// One missing provider ID may occur in multiple stages. Compare alternatives
// across those stages, but never borrow an account from another team by name.
export function summarizeHistory(rows,missing,history,claimed,taken,lookups){
  const players=new Map(),byBasis={confirmed:0,sharedPlayers:0,name:0,unresolved:0};
  const byHistory={available:0,noVerifiedAccounts:0,olderOnly:0,noMaps:0,noOrganization:0};
  const discovery={oneRecentName:0,oneOtherName:0,tagOnly:0,ambiguous:0,absent:0};
  const claims=new Map();
  let slots=0;
  for(const row of rows){
    const targets=row.players.filter(p=>missing.get(p.id)?.accounts.size===0);
    if(!targets.length)continue;
    const context=history.get(row.stage+':'+row.team);
    if(!context||!Object.hasOwn(byHistory,context.status)||!Object.hasOwn(byBasis,context.basis))
      throw Error('missing_history');
    byBasis[context.basis]++;
    if(context.discovery)discovery[context.discovery]++;
    for(const p of targets){
      slots++;
      if(!players.has(p.id))players.set(p.id,{statuses:new Set(),matches:new Set(),exact:new Set()});
      const entry=players.get(p.id);
      entry.statuses.add(context.status);
      const options=recentMapNameCandidates(context.accounts,p.name??'');
      for(const option of options){
        entry.matches.add(option.id);
        if(!claims.has(option.id))claims.set(option.id,new Set());
        claims.get(option.id).add(p.id);
        if(context.accounts.some(r=>r.account.id===option.id&&r.nameAtMatch&&
           discoveryQuery(r.nameAtMatch)===discoveryQuery(p.name)))entry.exact.add(option.id);
      }
    }
  }
  const hints={exact:0,variant:0,ambiguous:0,collision:0,none:0};
  let alreadySuggested=0,additional=0;
  for(const [id,entry] of players){
    // Report the most informative evidence available for each distinct player.
    byHistory[Object.keys(byHistory).find(status=>entry.statuses.has(status))]++;
    const prior=lookups.get(id)?.length>0;
    if(prior)alreadySuggested++;
    if(!entry.matches.size){hints.none++;continue;}
    if(entry.matches.size!==1||missing.get(id).names.size!==1){hints.ambiguous++;continue;}
    const [account]=entry.matches;
    if(taken.has(account)||claimed.has(account)||claims.get(account).size>1){hints.collision++;continue;}
    if(entry.exact.has(account))hints.exact++;
    else hints.variant++;
    if(!prior)additional++;
  }
  return {windowDays:45,maxMapsPerTeam:10,slots,uniquePlayers:players.size,rostersByBasis:byBasis,
    playersByHistory:byHistory,hints,alreadySuggested,additional,
    ...(Object.values(discovery).some(Boolean)?{unresolvedByDirectory:discovery}:{})};
}
