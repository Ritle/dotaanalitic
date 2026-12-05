import {test,expect,vi,afterEach} from 'vitest';
import {parseReplayHeader,readReplayHeader} from '../src/replay-header.js';
afterEach(()=>vi.unstubAllGlobals());

test('requires a complete Source 2 header and a server directory',()=>{
  const magic=Buffer.from('PBDEMS2\0'),directory=Buffer.from('/dota_v6999/dota');
  const body=Buffer.concat([Buffer.from([10,8]),magic,Buffer.from([50,directory.length]),directory]);
  const demo=Buffer.concat([magic,Buffer.alloc(8),Buffer.from([1,0,body.length]),body]);
  expect(parseReplayHeader(demo).version).toBe(6999);
  expect(()=>parseReplayHeader(demo.subarray(0,-1))).toThrow();
  expect(()=>parseReplayHeader(Buffer.from('not a replay'))).toThrow();
});
test('refuses full downloads and respects rate limits',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(new Response('full file',{status:200}))
    .mockResolvedValueOnce(new Response(null,{status:429,headers:{'Retry-After':'600'}}));
  vi.stubGlobal('fetch',fetcher);
  await expect(readReplayHeader('http://replay272.valve.net')).rejects.toThrow('replay_range_unavailable');
  await expect(readReplayHeader('http://replay272.valve.net')).rejects.toMatchObject({waitMs:600000});
});
