import {test,expect,vi} from 'vitest';
import {checkAdvance,SyncConflict} from '../src/modules/lineup-sync/registry';
import {reports,type Item} from '../src/modules/lineup-sync/snapshot';
import {LineupSender} from '../src/modules/lineup-sync/service';
import {SharedOwnerRoles,projectOwnerRoles} from '../src/modules/lineup-sync/shared-roles';
import {registryUrl} from '../src/modules/lineup-sync/transport';
import {readConfig} from '../src/config';

const boundAt='2026-01-01T10:00:00.000Z';
const players=[1,2,3,4,5].map(role=>({role,accountId:String(role+100),providerPlayerId:String(role+200)}));
function row(revision=1):Extract<Item,{providerTeamId:string}>{
  return {teamId:'34',providerTeamId:'22',bindingRevision:1,boundAt,roleRevision:revision,accounts:null,separateRoles:null,
    lineup:{providerTeamId:'22',bindingRevision:1,boundAt,roleRevision:revision,rosterSha256:'c'.repeat(64),players,
      rolesConfirmedAt:'2026-01-02T10:00:0'+revision+'.000Z'}};
}
test('distinct devices, scopes and private fields',()=>{
  const item=row(),other=row();other.tournamentId='100';other.lineup!.tournamentId='100';
  const snapshots=reports('pc37',[item,other]);
  expect(snapshots.map(s=>s.format)).toEqual(['shared-confirmed-lineups-v1','shared-confirmed-lineups-v2','shared-lineup-selections-v1']);
  expect(JSON.stringify(snapshots)).not.toContain('"teamId"');
  expect(()=>reports('pc1/other',[item])).toThrow();
  expect(()=>reports('pc1',[item,item])).toThrow();
  item.lineup!.players=players.map(p=>({...p,accountId:'201'}));
  expect(()=>reports('pc1',[item])).toThrow();
});

test('general roles follow the same five verified account pairs across devices',async()=>{
  const template=row().lineup!;
  const binding={usable:true,providerTeamId:'22',players:players.map(p=>({...p,playerId:String(90-p.role),
    name:'synthetic',proMaps:0,identityStatus:'verified' as const})).reverse()};
  const read=vi.fn(async()=>[template]);
  const roles=new SharedOwnerRoles(read);
  const [first,second]=await Promise.all([roles.forBinding(binding),roles.forBinding(binding)]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(first).toEqual({lineup:players.map(p=>({playerId:String(90-p.role),rolePos:p.role})),confirmedAt:template.rolesConfirmedAt});
  expect(second).toEqual(first);
  expect(projectOwnerRoles({...binding,usable:false},template)).toBeNull();
  expect(projectOwnerRoles(binding,{...template,tournamentId:'55'})).toBeNull();
  expect(projectOwnerRoles(binding,template,0)).toBeNull();
  for(const changed of [{accountId:'1234'},{providerPlayerId:'6789'},{identityStatus:'conflict' as const}]){
    expect(projectOwnerRoles({...binding,players:binding.players.map((p,i)=>i===0?{...p,...changed}:p)},template)).toBeNull();
  }
});
test('refuse missing, older, or divergent same-revision copies',()=>{
  const old=reports('pc2',[row(2)])[0]!;
  expect(()=>checkAdvance(old,[])).toThrow(SyncConflict);
  expect(()=>checkAdvance(old,[row(1)])).toThrow(SyncConflict);
  const mismatch=row(2);mismatch.lineup!.players=players.map(p=>({...p,accountId:String(500+p.role)}));
  expect(()=>checkAdvance(old,[mismatch])).toThrow(SyncConflict);
  expect(()=>checkAdvance(old,[row(3)])).not.toThrow();
});
test('network failure, retry, deduplication and change during transfer',async()=>{
  vi.useFakeTimers();
  try{
    let stamp='a';
    const send=vi.fn(async()=>[row()]).mockRejectedValueOnce(new Error('offline'));
    const service=new LineupSender(async()=>stamp,send);
    await service.tick();expect(service.status.state).toBe('retry');
    await service.tick();expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5001);await service.tick();expect(service.status.state).toBe('synced');
    await service.tick();expect(send).toHaveBeenCalledTimes(2);
    stamp='b';send.mockImplementationOnce(async()=>{stamp='c';return [row(2)];});
    await service.tick();expect(service.status.state).toBe('pending');
    await service.tick();expect(service.status.state).toBe('synced');
    stamp='d';send.mockRejectedValueOnce(new SyncConflict());
    await service.tick();expect(service.status.state).toBe('conflict');
    await service.stop();
  }finally{vi.useRealTimers();}
});
test('local opt-in only, no registry URL overrides',()=>{
  const env={DATABASE_URL:'postgres://localhost/catalog',RESEARCH_DATABASE_URL:'postgres://localhost/dota_registry',
    LINEUP_SYNC_ORIGIN:'pc8',LINEUP_SYNC_DATABASE:'catalog'};
  expect(readConfig(env).LINEUP_SYNC_ORIGIN).toBe('pc8');
  expect(readConfig({...env,DATABASE_URL:'postgres://localhost/other'}).LINEUP_SYNC_ORIGIN).toBeUndefined();
  expect(readConfig({...env,NODE_ENV:'test'}).LINEUP_SYNC_ORIGIN).toBeUndefined();
  expect(()=>registryUrl('postgres://external/dota_registry')).toThrow();
  expect(()=>registryUrl('postgres://localhost/dota_registry?host=external')).toThrow();
  expect(()=>readConfig({DATABASE_URL:'postgres://localhost/local',LINEUP_SYNC_ORIGIN:'pc2'})).toThrow();
});
test('keep unassigned accounts, role-only choices and the active roster distinct',()=>{
  const item=row(),{players,...binding}=item.lineup!;
  item.lineup=null;
  item.accounts={providerTeamId:binding.providerTeamId,rosterSha256:binding.rosterSha256,boundAt,
    bindingRevision:1,players:players.map(({accountId,providerPlayerId})=>({accountId,providerPlayerId}))};
  item.separateRoles={roleRevision:1,rolesConfirmedAt:binding.rolesConfirmedAt,accountsInRoleOrder:['1','2','3','4','5']};
  const [rosters,extra]=reports('pc1',[item,{teamId:'5',openDotaTeamId:'301',roleRevision:1,separateRoles:item.separateRoles}]);
  expect(rosters).toMatchObject({lineups:[],unavailable:['22']});
  expect(extra).toMatchObject({selections:[{pendingAccounts:item.accounts,separateRoles:item.separateRoles}],
    ownerTemplates:[{openDotaTeamId:'301',roles:item.separateRoles}]});
});

test('owner save schedules changed identity evidence during the normal recheck interval',async()=>{
  vi.useFakeTimers();
  let stamp='1:1:5:100';
  const send=vi.fn(async()=>[row()]);
  const sender=new LineupSender(async()=>stamp,send);
  try{
    sender.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    stamp='1:1:5:101';
    sender.wake();
    await vi.advanceTimersByTimeAsync(151);
    expect(send).toHaveBeenCalledTimes(2);
    sender.wake();
    await vi.advanceTimersByTimeAsync(151);
    expect(send).toHaveBeenCalledTimes(2);
  }finally{await sender.stop();vi.useRealTimers();}
});
