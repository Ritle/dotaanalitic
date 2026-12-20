import {afterAll,beforeAll,expect,test,vi} from 'vitest';
import {sql} from '@dota/db';
import {IngestionService,OpenDotaClient} from '@dota/ingestion';
import {testDatabase} from '../../../tests/helpers/postgres';
import {collectNextReplayPatch} from '../src/replay-patch.js';
import {reviewNextServerPatch} from '../src/server-patch-review.js';
import {ArchiveLimit} from '../src/server-patch-archive.js';

let fixture:Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{fixture=await testDatabase();},60000);
afterAll(async()=>{await fixture?.close();});

test('live import queues once, consumes the header and resolves a later build review offline',async()=>{
 const id='900000000001',url=`http://replay272.valve.net/570/${id}_123.dem.bz2`;
 const payload={match_id:id,leagueid:1,start_time:1700000000,duration:900,radiant_win:false,
   players:[],cluster:272,replay_salt:123,replay_url:url};
 const client=new OpenDotaClient({requestsPerMinute:45,maxRequests:24},{sleep:async()=>{},fetch:async endpoint=>
   Response.json(endpoint.pathname.endsWith('/heroes')?[]:endpoint.pathname.endsWith('/leagues')?
    [{leagueid:1,name:'Synthetic',tier:'professional'}]:payload)});
 const importer=new IngestionService(fixture.db,client);
 const read=vi.fn(async()=>({version:12345,sha:'a'.repeat(64)}));
 await importer.ingest(id);
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('idle');
 await importer.ingest(id,{queueReplayPatch:true});
 await importer.ingest(id,{queueReplayPatch:true});
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('header_read');
 expect(read).toHaveBeenCalledWith(url);
 const inspect=vi.fn(async()=>({patchLabel:'Synthetic',revision:'b'.repeat(40),steamBuildId:'1234',
   steamInfSha256:'c'.repeat(64),patchNotesSha256:'d'.repeat(64)}));
 expect(await reviewNextServerPatch(fixture.db,inspect)).toBe('confirmed');
 expect(await reviewNextServerPatch(fixture.db,inspect)).toBe('idle');
 expect(inspect).toHaveBeenCalledTimes(1);
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('idle');
 await importer.ingest(id,{queueReplayPatch:true});
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('idle');
 expect(read).toHaveBeenCalledTimes(1);
 expect((await sql`SELECT patch_label,server_version FROM reviewed_map_patch WHERE match_id=${id}`.execute(fixture.db)).rows)
   .toEqual([{patch_label:'Synthetic',server_version:12345}]);
 const another='900000000002';
 payload.match_id=another;
 await importer.ingest(another,{queueReplayPatch:true}); // URL still belongs to the first map.
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('idle');
 payload.replay_url=url.replace(id,another);
 await importer.ingest(another,{queueReplayPatch:true});
 expect(await collectNextReplayPatch(fixture.db,async()=>{throw Error('expired locator');})).toBe('retry');
 payload.replay_salt=124;
 payload.replay_url=payload.replay_url.replace('_123.', '_124.');
 await importer.ingest(another,{queueReplayPatch:true});
 expect(await collectNextReplayPatch(fixture.db,read)).toBe('confirmed');
 expect(read).toHaveBeenLastCalledWith(payload.replay_url);
 expect(read).toHaveBeenCalledTimes(2);
});

test('explicit map scope never downloads or resolves another map',async()=>{
 await sql`INSERT INTO matches(id,started_at,is_pro) VALUES(87001,now(),true),(87002,now(),true),(87003,now(),true)`.execute(fixture.db);
 await sql`INSERT INTO replay_patch_lookup(match_id,cluster,salt) VALUES(87001,1,1),(87002,1,2)`.execute(fixture.db);
 await sql`INSERT INTO replay_patch_lookup(match_id,cluster,salt,status,server_version,header_sha256,fetched_at)
  VALUES(87003,1,3,'header_read',6999,repeat('c',64),now())`.execute(fixture.db);
 const read=vi.fn(async()=>({version:6999,sha:'a'.repeat(64)}));
 expect(await collectNextReplayPatch(fixture.db,read,['87002'])).toBe('confirmed');
 expect(read).toHaveBeenCalledExactlyOnceWith('http://replay1.valve.net/570/87002_2.dem.bz2');
 expect(await collectNextReplayPatch(fixture.db,read,[])).toBe('idle');
 expect((await sql`SELECT attempts FROM replay_patch_lookup WHERE match_id=87001`.execute(fixture.db)).rows[0]).toEqual({attempts:0});
 expect((await sql`SELECT match_id FROM reviewed_map_patch WHERE match_id IN (87001,87003)`.execute(fixture.db)).rows).toHaveLength(0);
});

test('a provider cooldown also delays review of the next unknown build',async()=>{
 await sql`INSERT INTO matches(id,started_at,is_pro) VALUES (88001,now(),true),(88002,now(),true)`.execute(fixture.db);
 await sql`INSERT INTO replay_patch_lookup(match_id,cluster,salt,status,server_version,header_sha256,fetched_at)
   VALUES (88001,1,1,'header_read',88001,repeat('a',64),now()),(88002,1,2,'header_read',88002,repeat('b',64),now())`.execute(fixture.db);
 const limited=vi.fn(async()=>{throw new ArchiveLimit(600000);});
 expect(await reviewNextServerPatch(fixture.db,limited)).toBe('rate_limited');
 expect(await reviewNextServerPatch(fixture.db,limited)).toBe('idle');
 expect(limited).toHaveBeenCalledTimes(1);
 expect((await sql`SELECT 1 FROM reviewed_server_patch WHERE server_version IN (88001,88002)`.execute(fixture.db)).rows).toHaveLength(0);
});
