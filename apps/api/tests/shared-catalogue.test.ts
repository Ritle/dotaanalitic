import {afterEach,expect,test,vi} from 'vitest';
import {SharedCatalogueSearch} from '../src/modules/upcoming/shared-catalogue';

afterEach(()=>vi.useRealTimers());
const at='2026-12-03T10:00:00.000Z';
const observation={nickname:'Player',aliases:['Former'],recordedAt:at,origin:'pc2' as const,identityStatus:'verified' as const};
const report={sha256:'a'.repeat(64),publishedAt:at,name:'dota-team-player-catalogue-test.json',
  data:{format:'shared-team-player-catalogue-v1' as const,teams:[],players:['1','2'].map(accountId=>({accountId,observations:[observation]}))}};

test('parallel lookups reuse the snapshot and keep namesakes separate',async()=>{
  vi.useFakeTimers();
  const load=vi.fn(async()=>report),search=new SharedCatalogueSearch(load);
  const [a,b]=await Promise.all([search.search('players',' former '),search.search('players','PLAYER')]);
  expect(a?.items.map(p=>p.id)).toEqual(['1','2']);
  expect(b?.items.map(p=>p.id)).toEqual(['1','2']);
  expect(b?.items.every(p=>p.aliases===undefined)).toBe(true);
  expect(a).toEqual({...b,items:b?.items.map(p=>({...p,aliases:['Former']}))});
  expect(a?.items.every(p=>p.discovery&&!p.localPlayerId&&!p.profileSha256)).toBe(true);
  expect(await search.search('players','Form')).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(300_001);
  await search.search('players','Player');
  expect(load).toHaveBeenCalledTimes(2);
});

test('unavailable registry falls through with a bounded retry delay',async()=>{
  vi.useFakeTimers();
  const load=vi.fn(async()=>report).mockRejectedValueOnce(Error('connection unavailable'));
  const search=new SharedCatalogueSearch(load);
  expect(await search.search('players','Former')).toBeNull();
  expect(await search.search('players','Former')).toBeNull();
  vi.advanceTimersByTime(60_001);
  expect((await search.search('players','Former'))?.items).toHaveLength(2);
  expect(load).toHaveBeenCalledTimes(2);
});
