import {randomUUID} from 'node:crypto';
import {sql,IdentityProvisioner,PlayerCatalogueRepository,RoleProfileRepository,RosterCatalogueRepository} from '../../packages/db/dist/index.js';
import {prepareRosterReviews,CatalogueObservationSchema} from '../../packages/ingestion/dist/index.js';
import {RosterCatalogueApplySchema} from '../../packages/contracts/dist/index.js';
import {LineupTemplateRepository} from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import {LineupTemplateWriteSchema} from '../../apps/api/dist/modules/catalog/lineup-templates-contract.js';
import {requireMatch} from './exchange.mjs';
import {pairs,hash} from './decisions.mjs';

async function ownerId(db){
  const owners=(await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(db)).rows;
  requireMatch(owners.length===1,'owner');return owners[0].id;
}
async function resolveCards(db,row){
  const ids=[...new Set([...row.players.map(p=>p.accountId),...row.roles??[]])];
  const known=(await sql`SELECT id::text AS id,opendota_account_id::text AS account FROM players
    WHERE opendota_account_id=ANY(${ids}::bigint[])`.execute(db)).rows;
  const cards=await new PlayerCatalogueRepository(db).cards(known.map(p=>p.id));
  for(const p of known)requireMatch(cards.filter(c=>c.id===p.account&&c.localPlayerId===p.id).length===1,'identity_conflict');
  return cards;
}
// Only confirmed selections may request a missing card. The local OpenDota client
// must recheck the exact numeric profile. A peer can never supply identity proof.
async function provision(db,row,cards,fetchProfile){
  const selected=row.players.map(p=>({accountId:p.accountId,localPlayerId:cards.find(c=>c.id===p.accountId)?.localPlayerId}));
  const missing=selected.filter(p=>!p.localPlayerId);
  if(!missing.length)return;
  requireMatch(fetchProfile,'needs_profile');
  const profiles=[];
  for(const player of missing){
    const id=player.accountId;
    const evidence=(await sql`SELECT 1 FROM player_account_evidence WHERE external_account_id=${id}
      UNION SELECT 1 FROM player_external_accounts WHERE external_account_id=${id} LIMIT 1`.execute(db)).rows;
    requireMatch(evidence.length===0,'identity_conflict');
    const obs=CatalogueObservationSchema.parse(await fetchProfile(id));
    requireMatch(obs.source.endpoint==='/players/'+id&&hash(obs.rawBody)===obs.source.payloadSha256,'profile_mismatch');
    player.profileSha256=obs.source.payloadSha256;profiles.push(obs);
  }
  const reviews=prepareRosterReviews(null,null,selected,profiles,new Date().toISOString());
  const provisioner=new IdentityProvisioner(db);
  for(const review of reviews){
    const plan=await provisioner.preview(review);
    requireMatch(plan.status!=='blocked','identity_conflict');
    await provisioner.apply(review,plan.fingerprint);
  }
}
async function guard(db,owner,local,row){
  const repo=new RosterCatalogueRepository(db);
  const binding=await repo.latest(owner,row.id);
  if(!local)requireMatch(!binding,'local_changed');
  else requireMatch(binding?.usable&&binding.revision===local.binding&&binding.recordedAt===local.boundAt&&
    pairs(binding.players)===pairs(local.players),'local_changed');
  const links=new PlayerCatalogueRepository(db);
  for(const p of row.players){
    const found=await links.link(owner,p.providerPlayerId);
    requireMatch(found.rows.every(q=>q.accountId===p.accountId),'link_conflict');
    const conflicts=await sql`SELECT 1 FROM provider_player_links WHERE owner_user_id=${owner}::uuid
      AND provider='pandascore' AND account_id=${p.accountId} AND external_player_id<>${p.providerPlayerId} LIMIT 1`.execute(db);
    requireMatch(!conflicts.rows.length,'link_conflict');
  }
  return binding;
}

export async function receive(db,local,row,fetchProfile,source=row){
  const owner=await ownerId(db);
  const initial=await guard(db,owner,local,row);
  const change=!local||pairs(local.players)!==pairs(row.players);
  if(change)await provision(db,row,await resolveCards(db,row),fetchProfile);
  // Provision an organization before taking template/binding locks. The catalogue
  // has its own organization locks; never acquire those in the opposite order.
  // As with missing player cards, a rejected receipt may leave an empty card.
  const catalogue=new RosterCatalogueRepository(db),team=row.team;
  const org=initial?{id:initial.teamId,name:initial.teamName}:team.provider==='pandascore'?
    await catalogue.pandaTeam(row.id,row.name,{fetchedAt:team.fetchedAt,payloadSha256:team.payloadSha256}):
    await catalogue.openDotaTeam(team.externalTeamId,row.name,null,team.fetchedAt);
  const write=()=>db.transaction().setIsolationLevel('serializable').execute(async tx=>{
    await sql`SET LOCAL lock_timeout='5s'`.execute(tx);
    await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
    requireMatch(await ownerId(tx)===owner,'owner_changed');
    const actor=(await sql`SELECT id FROM app_users WHERE id=${owner}::uuid AND is_active
      AND account_role='owner' FOR SHARE`.execute(tx)).rows;
    requireMatch(actor.length===1,'owner_changed');
    // Same order as LineupTemplateRepository.save: actor, team, binding, links.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-team:'+org.id},0))`.execute(tx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'catalogue-binding:'+owner+':'+row.id},0))`.execute(tx);
    for(const p of [...row.players].sort((a,b)=>a.providerPlayerId.localeCompare(b.providerPlayerId)))
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'player-link:'+owner+':'+p.providerPlayerId},0))`.execute(tx);
    if(source!==row)for(const [i,account] of source.roles.entries()){
      if(account===row.roles[i])continue;
      const active=await sql`SELECT 1 FROM player_comparison_accounts c
        JOIN players p ON p.id=c.primary_id JOIN players q ON q.id=c.additional_id
        WHERE c.owner_id=${owner}::uuid AND c.revoked_at IS NULL AND c.confirmed_at<clock_timestamp()
        AND p.opendota_account_id IN (${account},${row.roles[i]})
        AND q.opendota_account_id IN (${account},${row.roles[i]}) FOR SHARE OF c`.execute(tx);
      requireMatch(active.rows.length===1,'link_conflict');
    }
    const previous=await guard(tx,owner,local,row);
    requireMatch(!previous||previous.teamId===org.id,'organization_changed');
    const repo=new RosterCatalogueRepository(tx),templates=new LineupTemplateRepository(tx);
    const cards=await resolveCards(tx,row);
    const card=id=>{const found=cards.filter(c=>c.id===id);requireMatch(found.length===1,'needs_card');return found[0];};
    requireMatch(!(await sql`SELECT 1 FROM expected_roster_catalogue_bindings WHERE team_id=${org.id}
      AND provider_team_id<>${row.id} LIMIT 1`.execute(tx)).rows.length,'team_conflict');
    const current=(await templates.report(org.id)).current;
    requireMatch((current?.revision??0)===(local?.revision??0)&&
      (current?.confirmedAt??null)===(local?.confirmedAt??null),'role_changed');
    if(current){
      const ids=current.lineup.toSorted((a,b)=>a.rolePos-b.rolePos).map(p=>p.playerId);
      const oldCards=await new PlayerCatalogueRepository(tx).cards(ids);
      requireMatch(ids.every((id,i)=>oldCards.some(c=>c.localPlayerId===id&&c.id===local.roles[i])),'role_changed');
      requireMatch(row.roles,'template_withdrawal');
    }
    const now=new Date().toISOString();
    if(change){
      requireMatch(!previous||local.team.provider===team.provider&&local.team.externalTeamId===team.externalTeamId,'organization_changed');
      const rev=await repo.revision(owner,row.id);
      requireMatch(rev===(local?.binding??0),'scoped_revision');
      const players=row.players.map(p=>({...p,localPlayerId:card(p.accountId).localPlayerId}));
      const request=RosterCatalogueApplySchema.parse({requestId:randomUUID(),providerTeamId:row.id,
        teamProvider:team.provider,teamId:team.externalTeamId,expectedRevision:rev,rosterSha256:row.rosterSha256,
        registrySha256:null,players,confirmedByOwner:true});
      const localCards=players.map(p=>({...card(p.accountId),aliases:undefined}));
      const saved=await repo.save(owner,request,{providerTeamId:row.id,teamId:org.id,teamName:org.name,
        revision:rev+1,recordedAt:now,usable:true,players:players.map(p=>({...p,playerId:p.localPlayerId,
          identityStatus:'verified',name:card(p.accountId).name,proMaps:0})),
        source:{provider:'local',team,rosterFetchedAt:row.rosterFetchedAt,rosterSha256:row.rosterSha256,
          localCards,fetchedAt:now,payloadSha256:hash(JSON.stringify(localCards))}});
      requireMatch(saved.usable&&pairs(saved.players)===pairs(row.players),'unusable_binding');
      if(row.context){
        const profiles=new RoleProfileRepository(tx),old=await profiles.binding(owner,org.id);
        if(!old.revision||old.binding.pandaTeamId===row.id&&old.binding.pandaTournamentId===row.context)
          await profiles.saveBinding(owner,org.id,{expectedRevision:old.revision,requestId:randomUUID(),confirmedByOwner:true,
            binding:{...old.binding,pandaTeamId:row.id,pandaTournamentId:row.context,
              pandaPlayers:players.map(p=>({playerId:p.localPlayerId,providerPlayerId:p.providerPlayerId}))}});
      }
    }
    if(row.roles&&row.roles.join()!==local?.roles?.join()){
      const lineup=row.roles.map((id,i)=>({playerId:card(id).localPlayerId,rolePos:i+1}));
      const input=LineupTemplateWriteSchema.parse({requestId:randomUUID(),confirmedByOwner:true,expectedRevision:current?.revision??0,lineup});
      const applied=await templates.save(owner,org.id,input);
      // Revisions are allocated across all scopes, while expectedRevision is
      // scoped to the general template. Tournament saves may consume numbers.
      requireMatch(applied.revision>input.expectedRevision&&!applied.scope&&
        JSON.stringify(applied.lineup)===JSON.stringify(lineup),'role_changed');
    }
    return {team:org.id,id:row.id};
  });
  // A concurrent scoped save may commit while this serializable transaction
  // waits for the team lock. Retry with a fresh snapshot and ALL original guards.
  for(let attempt=0;;attempt++){
    try{return await write();}catch(error){
      // PostgreSQL may report the allocator's stale snapshot as a unique
      // violation instead of 40001. Retry only this specific revision key.
      const staleRevision=error.code==='23505'&&error.constraint==='owner_lineup_templates_team_id_revision_key';
      if((error.code!=='40001'&&!staleRevision)||attempt>=2)throw error;
    }
  }
}
