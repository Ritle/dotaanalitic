import {afterAll,beforeAll,expect,test,vi} from 'vitest';
import {sql} from '@dota/db';
import {IngestionService,OpenDotaClient} from '@dota/ingestion';
import {testDatabase} from '../../../tests/helpers/postgres';
import {collectNextReplayPatch} from '../src/replay-patch.js';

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
 await sql`INSERT INTO reviewed_server_patch VALUES(12345,'Synthetic','test-ref')`.execute(fixture.db);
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
