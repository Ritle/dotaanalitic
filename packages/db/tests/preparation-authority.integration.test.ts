import {describe,it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {sql} from '../src/index.js';
import {PreparationAuthority} from '../src/preparation-authority.js';
import {PreparationWriteSchema} from '../../contracts/src/preparation-authority.js';
import {syncTable} from '../../../tools/research/sync-operational-copy.mjs';
import {operationalFields} from '../../../tools/research/operational-copy-projection.mjs';

const scope={tournamentId:'9007199254740993',providerTeamId:'101'};
function command(expectedRevision=0){return {requestId:randomUUID(),expectedRevision,scope,
 selection:{players:[1,2,3,4,5].map(i=>({providerPlayerId:String(500+i),accountId:String(300+i),rolePos:i})),
 source:{rosterSha256:'a'.repeat(64),identityProofSha256:'b'.repeat(64),roleProofSha256:'c'.repeat(64),
 observedAt:'2026-01-01T00:00:00.000Z',knownAt:null,fetchedAt:'2026-01-01T01:00:00.000Z'},policyVersion:'synthetic-v1'}};}

describe('shared preparation authority',()=>{
 it('rejects duplicate identities/roles, extra fields and inverted source clocks',()=>{
  expect(PreparationWriteSchema.parse(command()).scope.tournamentId).toBe(scope.tournamentId);
  for(const field of ['accountId','providerPlayerId','rolePos'] as const){
   const c=command();Object.assign(c.selection.players[1]!,{[field]:c.selection.players[0]![field]});
   expect(PreparationWriteSchema.safeParse(c).success).toBe(false);
  }
  expect(PreparationWriteSchema.safeParse({...command(),origin:'owner'}).success).toBe(false);
  const c=command();c.selection.source.observedAt='2026-02-01T00:00:00.000Z';
  expect(PreparationWriteSchema.safeParse(c).success).toBe(false);
 });
 it('preserves manual decisions, rejects stale commands and retries without duplicate revisions',async()=>{
  const temp=await testDatabase();
  try{
   const owner=randomUUID();
   await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(temp.db);
   const repo=new PreparationAuthority(temp.db),first=command();
   const auto=await repo.automatic(owner,first);expect(auto.status).toBe('saved');expect(auto.decision.origin).toBe('automatic');
   expect(await repo.automatic(owner,first)).toEqual(auto);
   const reordered=structuredClone(first);reordered.selection.players.reverse();
   expect(await repo.automatic(owner,reordered)).toEqual(auto);
   const unchanged=await repo.automatic(owner,{...first,requestId:randomUUID(),expectedRevision:1});
   expect(unchanged.status).toBe('unchanged');expect(unchanged.decision.revision).toBe(1);
   await expect(repo.automatic(owner,{...first,selection:{...first.selection,policyVersion:'changed'}})).rejects.toMatchObject({code:'request_conflict'});
   const manual=command(1);[manual.selection.players[0]!.rolePos,manual.selection.players[1]!.rolePos]=[2,1];
   const saved=await repo.owner(owner,manual);expect(saved.decision.revision).toBe(2);expect(saved.decision.origin).toBe('owner');
   const refreshed=structuredClone(manual);refreshed.requestId=randomUUID();refreshed.expectedRevision=2;
   refreshed.selection.source.fetchedAt='2026-01-02T01:00:00.000Z';refreshed.selection.source.rosterSha256='d'.repeat(64);
   const retained=await repo.automatic(owner,refreshed);
   expect(retained.status).toBe('unchanged');expect(retained.decision).toEqual(saved.decision);
   await expect(repo.automatic(owner,command(1))).rejects.toMatchObject({code:'revision_conflict'});
   await expect(repo.automatic(owner,command(2))).rejects.toMatchObject({code:'manual_protected'});
   expect(await repo.owner(owner,manual)).toEqual(saved);
   expect((await repo.current(owner,scope))!.revision).toBe(2);
   const other={...command(),scope:{...scope,tournamentId:'102'}};
   expect((await repo.automatic(owner,other)).decision.revision).toBe(1);
   const stale=structuredClone(other);stale.requestId=randomUUID();stale.expectedRevision=1;
   stale.selection.source.fetchedAt='2026-01-01T00:30:00.000Z';
   await expect(repo.automatic(owner,stale)).rejects.toMatchObject({code:'stale_source'});
   const competing=await Promise.allSettled([repo.owner(owner,command(2)),repo.owner(owner,command(2))]);
   expect(competing.filter(r=>r.status==='fulfilled')).toHaveLength(1);
   expect(competing.filter(r=>r.status==='rejected')).toHaveLength(1);
   const current=await repo.current(owner,scope);expect(current!.revision).toBe(3);
   // A prior request remains reproducible even after the current revision changed.
   expect(await new PreparationAuthority(temp.db).owner(owner,manual)).toEqual(saved);
   const future={...command(),scope:{...scope,tournamentId:'103'}};
   future.selection.source.fetchedAt='2099-01-01T00:00:00.000Z';
   await expect(repo.automatic(owner,future)).rejects.toMatchObject({code:'future_source'});
   expect(await repo.current(owner,future.scope)).toBeNull();
   const retry={...command(),scope:{...scope,tournamentId:'104'}};
   const simultaneous=await Promise.all([repo.automatic(owner,retry),repo.automatic(owner,retry)]);
   expect(simultaneous[0]).toEqual(simultaneous[1]);
   expect((await repo.current(owner,retry.scope))!.revision).toBe(1);
   const crossScope={...retry,scope:{...scope,tournamentId:'105'}};
   await expect(repo.automatic(owner,crossScope)).rejects.toMatchObject({code:'request_conflict'});
   await expect(sql`UPDATE preparation_authority.decisions SET origin='automatic'`.execute(temp.db)).rejects.toThrow();
   await expect(sql`DELETE FROM preparation_authority.requests`.execute(temp.db)).rejects.toThrow();
   await sql`UPDATE app_users SET is_active=false WHERE id=${owner}`.execute(temp.db);
   await expect(repo.owner(owner,command(3))).rejects.toMatchObject({code:'owner_unavailable'});
  }finally{await temp.close();}
 },45000);
 it('keeps authority decisions unchanged when the existing operational copier advances and repeats',async()=>{
  const temp=await testDatabase(),clients=[new pg.Client({connectionString:temp.url}),new pg.Client({connectionString:temp.url})];
  try{
   const owner=randomUUID();
   await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(temp.db);
   const repo=new PreparationAuthority(temp.db),decision=await repo.owner(owner,command());
   expect(Object.keys(operationalFields).some(name=>name.includes('preparation'))).toBe(false);
   for(const c of clients){await c.connect();await c.query('CREATE TEMP TABLE owner_lineup_templates (LIKE public.owner_lineup_templates INCLUDING CONSTRAINTS)');}
   const [source,target]=clients.map(c=>({query:(text:string,args?:unknown[])=>c.query(text.replaceAll('public.','pg_temp.'),args)}));
   const add=async(revision:number)=>clients[0]!.query(`INSERT INTO pg_temp.owner_lineup_templates
    (id,team_id,revision,owner_user_id,owner_login,request_id,lineup,request,confirmed_at)
    VALUES($1::integer,1,$1::integer,$2,'synthetic',gen_random_uuid(),$3,'{}',now())`,
    [revision,owner,JSON.stringify([1,2,3,4,5].map(i=>({rolePos:i,playerId:String(i+revision)})))]);
   await add(1);expect((await syncTable(source,target,'owner_lineup_templates')).inserted).toBe(1);
   await add(2);expect((await syncTable(source,target,'owner_lineup_templates')).inserted).toBe(1);
   const repeated=await syncTable(source,target,'owner_lineup_templates');
   expect(repeated.inserted+repeated.updated).toBe(0);
   expect(await repo.current(owner,scope)).toEqual(decision.decision);
   expect((await sql`SELECT * FROM preparation_authority.decisions`.execute(temp.db)).rows).toHaveLength(1);
  }finally{await Promise.allSettled(clients.map(c=>c.end()));await temp.close();}
 },45000);
});
