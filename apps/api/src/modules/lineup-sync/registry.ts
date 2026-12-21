import {createHash} from 'node:crypto';
import {sql,type Db,type Executor} from '@dota/db';
import {accountsSchema,collect,keyOf,originSchema,reportSchema,reports,type Item,type Report} from './snapshot.js';

export const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value));
type ReportKey=Pick<Report,'format'|'origin'>;
const nameOf=(report:ReportKey)=>report.format+'-'+report.origin+'.json';
export class SyncConflict extends Error {}
const ensure=(ok:boolean)=>{if(!ok)throw new SyncConflict('registry_conflict');};

async function head(db:Executor,report:ReportKey){
  const name=nameOf(report);
  const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"'+name+'",');
  const index=(await sql<{body:Buffer;sha256:string}>`
    SELECT body,sha256 FROM public.research_artifacts
    WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR ${prefix.length}) END=${prefix}
    ORDER BY stored_at DESC,sha256 LIMIT 1`.execute(db)).rows[0];
  if(!index)return null;
  ensure(sha(index.body)===index.sha256);
  const meta=JSON.parse(index.body.toString()) as Record<string,unknown>;
  ensure(meta.name===name&&meta.reportFormat===report.format&&typeof meta.sha256==='string'&&/^[a-f0-9]{64}$/.test(meta.sha256));
  const file=(await sql<{body:Buffer}>`SELECT body FROM public.research_artifacts WHERE sha256=${meta.sha256}`.execute(db)).rows[0];
  if(!file||sha(file.body)!==meta.sha256)throw new SyncConflict('registry_integrity');
  const snapshot=(report.format==='shared-lineup-selections-v1'?accountsSchema:reportSchema).parse(JSON.parse(file.body.toString()));
  ensure(snapshot.format===report.format&&snapshot.origin===report.origin);
  return {digest:sha(file.body),snapshot};
}

/** Both indexes are committed together by publish(). A pending selection withdraws any older roles. */
export async function readOwnerTemplates(db:Db){
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const full=(await head(tx,{origin:'pc1',format:'shared-confirmed-lineups-v1'}))?.snapshot;
    const choices=(await head(tx,{origin:'pc1',format:'shared-lineup-selections-v1'}))?.snapshot;
    if(!full||!('lineups' in full)||!choices||!('selections' in choices))throw new SyncConflict('owner_templates_unavailable');
    const selections=new Map(choices.selections.filter(row=>!row.tournamentId).map(row=>[row.providerTeamId,row]));
    ensure(selections.size===choices.selections.filter(row=>!row.tournamentId).length);
    return full.lineups.filter(row=>{
      const current=selections.get(row.providerTeamId);
      return current&&!current.pendingAccounts&&!current.separateRoles&&current.bindingRevision===row.bindingRevision&&
        current.roleRevision===row.roleRevision&&current.boundAt===row.boundAt;
    });
  });
}

// Each workstation owns only its channel. Never replace a newer snapshot after a restore or a concurrent save.
export function checkAdvance(previous:Report,items:Item[]){
  const byKey=new Map(items.filter(i=>'providerTeamId' in i).map(item=>[keyOf(item),item]));
  if('selections' in previous){
    for(const old of previous.ownerTemplates??[]){
      const current=items.filter(i=>'openDotaTeamId' in i).find(i=>i.openDotaTeamId===old.openDotaTeamId);
      if(!current)continue; // May now be bound to a verified PandaScore team.
      ensure(current.roleRevision>=old.roleRevision);
      if(current.roleRevision===old.roleRevision&&current.separateRoles&&old.roles)
        ensure(JSON.stringify(current.separateRoles)===JSON.stringify(old.roles));
    }
  }
  if('unavailable' in previous){
    for(const k of previous.unavailable)ensure(byKey.has(typeof k==='string'?'global:'+k:keyOf(k)));
  }
  for(const old of 'selections' in previous?previous.selections:previous.lineups){
    const row=byKey.get(keyOf(old));
    if(!row||row.bindingRevision<old.bindingRevision)throw new SyncConflict('stale_binding');
    if(row.bindingRevision>old.bindingRevision){
      ensure(row.boundAt>old.boundAt);
      continue;
    }
    ensure(row.boundAt===old.boundAt&&row.roleRevision>=(old.roleRevision??0));
    if('players' in old){
      if(!row.lineup){
        // A newly confirmed template for another five must withdraw the obsolete assignment.
        ensure(row.roleRevision>old.roleRevision||!row.accounts);
        continue;
      }
      ensure(row.lineup.rosterSha256===old.rosterSha256);
      if(row.roleRevision===old.roleRevision)ensure(JSON.stringify(row.lineup)===JSON.stringify(old));
      else ensure(row.lineup.rolesConfirmedAt>old.rolesConfirmedAt);
    }else{
      if(old.pendingAccounts&&row.accounts)ensure(JSON.stringify(old.pendingAccounts)===JSON.stringify(row.accounts));
      if(old.separateRoles&&row.separateRoles&&row.roleRevision===old.roleRevision)
        ensure(JSON.stringify(row.separateRoles)===JSON.stringify(old.separateRoles));
    }
  }
}

export async function publish(remote:Db,origin:string,read:()=>Promise<Item[]>){
  originSchema.parse(origin);
  const result=await remote.transaction().execute(async tx=>{
    await sql`SET LOCAL lock_timeout='10s'`.execute(tx);
    await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
    // Take the same locks as the existing manual exporters, in one deterministic order.
    for(const format of ['shared-confirmed-lineups-v1','shared-confirmed-lineups-v2','shared-lineup-selections-v1']){
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${format+'-'+origin+'.json'},0))`.execute(tx);
    }
    const items=await read(),published=[];
    if(!items.length)throw new SyncConflict('empty_catalogue');
    for(const report of reports(origin,items)){
      const body=encode(report),digest=sha(body),previous=await head(tx,report);
      if(previous?.digest!==digest){
        if(previous)checkAdvance(previous.snapshot,items);
        const index=encode({format:'shared-research-report-v1',name:nameOf(report),reportFormat:report.format,
          sha256:digest,previousSha256:previous?.digest??null,publishedAt:new Date().toISOString()});
        for(const bytes of [body,index]){
          await sql`INSERT INTO public.research_artifacts(sha256,body) VALUES(${sha(bytes)},${bytes})
            ON CONFLICT(sha256) DO NOTHING`.execute(tx);
        }
      }
      published.push({report,digest,changed:previous?.digest!==digest});
    }
    return {items,published};
  });
  // Receipt only after commit and independent index + exact body readback.
  for(const {report,digest} of result.published)ensure((await head(remote,report))?.digest===digest);
  return result;
}

export const deliver=(local:Db,remote:Db,origin:string)=>publish(remote,origin,()=>collect(local));
