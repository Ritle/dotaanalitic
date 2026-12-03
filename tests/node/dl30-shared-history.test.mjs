import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {decodeHistory,loadSharedHistory} from '../../tools/research/dl30-shared-history.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
test('requires the registered compressed and uncompressed bytes before using a history revision',()=>{
  const data={format:'dl30-bo3-preparation-history-v1',candidate:'test',frozenAt:'2026-01-01T00:00:00.000Z',
    history:{maps:[],identities:[],syntheticOnly:false}};
  const raw=Buffer.from(JSON.stringify(data)), bytes=gzipSync(raw);
  const manifest={bytes:raw.length,compressedBytes:bytes.length,jsonSha256:hash(raw),
    artifactSha256:hash(bytes),maps:0,identityEvidence:0};
  assert.deepEqual(decodeHistory(bytes,manifest),data);
  for (const change of [{jsonSha256:'0'.repeat(64)},{artifactSha256:'0'.repeat(64)},{bytes:1},{maps:1}]) {
    assert.throws(()=>decodeHistory(bytes,{...manifest,...change}));
  }
});

test('a corrupt registry revision stays an error even with a local fallback',async()=>{
  let localCalls=0;
  const local=async()=>{localCalls++;throw Error('unexpected local access');};
  await assert.rejects(loadSharedHistory({url:'fixture',loadBlob:async()=>Buffer.from('bad'),
    loadCache:local,rebuild:local}),/invalid compressed history/);
  assert.equal(localCalls,0);
});

test('a disconnected operator can only reconstruct the registered revision',async()=>{
  const fail=code=>{throw Object.assign(Error(code),{code});};
  await assert.rejects(loadSharedHistory({url:'fixture',loadBlob:async()=>fail('ECONNREFUSED'),
    loadCache:async()=>fail('ENOENT'),rebuild:async()=>({history:'wrong revision'})}),/local reconstruction differs/);
});
