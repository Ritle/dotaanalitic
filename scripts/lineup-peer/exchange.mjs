import {sql} from '../../packages/db/dist/index.js';
import {reportSchema,accountsSchema,originSchema} from '../../apps/api/dist/modules/lineup-sync/snapshot.js';
import {hash,manifest,open,pairs,seal} from './decisions.mjs';

export const requireMatch=(ok,code)=>{if(!ok)throw Error(code);};
const bytes=v=>Buffer.from(JSON.stringify(v));
const nameOf=(format,origin)=>format+'-'+originSchema.parse(origin)+'.json';
export async function head(tx,format,origin){
  const name=nameOf(format,origin);
  const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"'+name+'",');
  const index=(await sql`SELECT body,sha256 FROM public.research_artifacts
    WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR ${prefix.length}) END=${prefix}
    ORDER BY stored_at DESC,sha256 LIMIT 1`.execute(tx)).rows[0];
  if(!index)return null;
  requireMatch(hash(index.body)===index.sha256,'index_integrity');
  const entry=JSON.parse(index.body);
  requireMatch(entry.reportFormat===format&&entry.name===name&&/^[a-f0-9]{64}$/.test(entry.sha256),'index_invalid');
  const file=(await sql`SELECT body FROM public.research_artifacts WHERE sha256=${entry.sha256}
    AND octet_length(body)<=8388608`.execute(tx)).rows[0];
  requireMatch(file&&hash(file.body)===entry.sha256,'body_integrity');
  return {digest:entry.sha256,body:JSON.parse(file.body)};
}
export async function readReports(tx,origin){
  const full=await head(tx,'shared-confirmed-lineups-v1',origin);
  const extra=await head(tx,'shared-lineup-selections-v1',origin);
  if(!full||!extra)return null;
  const a=reportSchema.parse(full.body),b=accountsSchema.parse(extra.body);
  requireMatch(a.origin===origin&&b.origin===origin&&a.format==='shared-confirmed-lineups-v1','wrong_origin');
  const scoped=b.selections.filter(r=>!r.tournamentId);
  requireMatch(new Set(scoped.map(s=>s.providerTeamId)).size===scoped.length&&
    scoped.length===a.lineups.length+a.unavailable.length,'inconsistent_index');
  return {origin,main:full.digest,extra:extra.digest,entries:scoped.map(s=>{
    const id=s.providerTeamId;
    const line=a.lineups.find(f=>f.providerTeamId===id);
    const source=line??s.pendingAccounts;
    if(!source)return {id,blocked:true};
    requireMatch((line?!s.pendingAccounts&&!s.separateRoles:a.unavailable.includes(id))&&
      source.bindingRevision===s.bindingRevision&&source.boundAt===s.boundAt&&
      (line?.roleRevision??s.separateRoles?.roleRevision??null)===s.roleRevision,'inconsistent_binding');
    return {id,binding:s.bindingRevision,boundAt:s.boundAt,rosterSha256:source.rosterSha256,
      players:source.players.map(({providerPlayerId,accountId})=>({providerPlayerId,accountId})),
      revision:s.roleRevision??0,confirmedAt:line?.rolesConfirmedAt??s.separateRoles?.rolesConfirmedAt??null,
      roles:line?.players.map(p=>p.accountId)??s.separateRoles?.accountsInRoleOrder??null};
  }),scoped:b.selections.length-scoped.length,standalone:b.ownerTemplates?.length??0};
}
// Read only the global owner binding. Never copy a local key, link token or historical clock as the local save time.
export async function describe(db,reports){
  const records=(await sql`SELECT DISTINCT ON (provider_team_id) provider_team_id::text AS id, binding,revision,
    t.opendota_team_id::text AS od,c.external_team_id::text AS ps, b.team_id::text AS local_id
    FROM expected_roster_catalogue_bindings b JOIN teams t ON t.id=b.team_id
    LEFT JOIN provider_team_catalogue c ON c.team_id=t.id AND c.provider='pandascore'
    WHERE binding#>>'{source,tournamentId}' IS NULL ORDER BY provider_team_id,b.revision DESC`.execute(db)).rows;
  const roles=(await sql`SELECT DISTINCT ON (team_id) team_id::text AS team,revision,confirmed_at,lineup
    FROM owner_lineup_templates WHERE request->'scope' IS NULL ORDER BY team_id,revision DESC`.execute(db)).rows;
  const ids=[...new Set(roles.flatMap(t=>t.lineup.map(p=>p.playerId)))];
  const cards=(await sql`SELECT id::text AS id,opendota_account_id::text AS account FROM players
    WHERE id=ANY(${ids}::bigint[])`.execute(db)).rows;
  const hints=(await sql`SELECT DISTINCT ON (team_id) team_id::text AS team,binding
    FROM role_profile_bindings ORDER BY team_id,revision DESC`.execute(db)).rows;
  const rows=[];
  for(const entry of reports.entries){
    if(entry.blocked)continue;
    const record=records.find(r=>r.id===entry.id);
    const b=record?.binding,t=roles.find(t=>t.team===record?.local_id);
    const team=b?.source.team;
    const accounts=t?.lineup.toSorted((a,b)=>a.rolePos-b.rolePos).map(p=>cards.find(c=>c.id===p.playerId)?.account);
    if(!team||b.source.rosterSha256!==entry.rosterSha256||b.recordedAt!==entry.boundAt||
      record.revision!==entry.binding||pairs(b.players)!==pairs(entry.players)||
      (team.provider==='pandascore'?record.ps:record.od)!==team.externalTeamId||
      (t?.revision??0)!==entry.revision||(t?.confirmed_at.toISOString()??null)!==entry.confirmedAt||
      (accounts?.join()??null)!==(entry.roles?.join()??null))continue;
    const hint=hints.find(h=>h.team===record.local_id)?.binding;
    const context=hint?.pandaTeamId===entry.id&&b.players.every(p=>hint.pandaPlayers.some(h=>
      h.playerId===p.playerId&&h.providerPlayerId===p.providerPlayerId))?hint.pandaTournamentId:null;
    rows.push({...entry,name:b.teamName,team,context,rosterFetchedAt:b.source.rosterFetchedAt});
  }
  return manifest.parse({format:'owner-lineup-peer-v1',origin:reports.origin,main:reports.main,extra:reports.extra,rows});
}
export async function publishPeer(remote,data,key){
  const file=seal(data,key),body=bytes({format:data.format,...file}),sha256=hash(body),name=nameOf(data.format,data.origin);
  await remote.transaction().execute(async tx=>{
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name},0))`.execute(tx);
    const reports=await readReports(tx,data.origin);
    requireMatch(reports?.main===data.main&&reports.extra===data.extra,'source_changed');
    if((await head(tx,data.format,data.origin))?.digest===sha256)return;
    const index=bytes({format:'shared-research-report-v1',name,reportFormat:data.format,sha256});
    for(const f of [body,index])await sql`INSERT INTO public.research_artifacts(sha256,body)
      VALUES(${hash(f)},${f}) ON CONFLICT(sha256) DO NOTHING`.execute(tx);
  });
  requireMatch((await head(remote,data.format,data.origin))?.digest===sha256,'missing_receipt');
  return sha256;
}
export async function readSigned(tx,reports,key){
  const file=await head(tx,'owner-lineup-peer-v1',reports.origin);
  requireMatch(file,'peer_not_published');
  const data=open(file.body,reports.origin,key);
  requireMatch(data.main===reports.main&&data.extra===reports.extra,'peer_outdated');
  for(const r of data.rows){
    const s=reports.entries.find(i=>i.id===r.id);
    requireMatch(s&&!s.blocked&&s.binding===r.binding&&s.boundAt===r.boundAt&&s.rosterSha256===r.rosterSha256&&
      s.revision===r.revision&&r.confirmedAt===s.confirmedAt&&pairs(s.players)===pairs(r.players)&&
      s.roles?.join()===r.roles?.join(),'peer_mismatch');
  }
  return data;
}
