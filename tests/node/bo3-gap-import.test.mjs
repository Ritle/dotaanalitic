import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { historySignature } from '../../tools/research/bo3-gap-import.mjs';

test('baseline comparison binds map evidence, side, cutoff and canonical members while allowing new audit timestamps',()=>{
  const map={matchId:'9',seriesKey:'opendota:10',startedAtUs:'100',completedAtUs:'110',teamAWon:true,isPro:true,
    teamA:[{accountId:'1',playerId:'3'}],teamB:[{accountId:'2',playerId:'4'}],payloadSha256:'a',fetchedAtUs:'200'};
  const input={inventory:{metadata:[],source:{candidates:[{matchId:'9'}]}},
    history:{maps:[map],identities:[],warmupFromAtUs:'0'}};
  const initial=historySignature(input);
  map.labelVerifiedAtUs='300';
  assert.deepEqual(historySignature(input),initial);
  for(const change of [{teamAWon:false},{completedAtUs:'111'},{teamA:map.teamB},{seriesKey:'opendota:11'},{payloadSha256:'b'}]) {
    const modified=structuredClone(input);
    Object.assign(modified.history.maps[0],change);
    assert.notDeepEqual(historySignature(modified),initial);
  }
});

test('isolated import receipts account for every reviewed map, target use and replay',async()=>{
  const root=new URL('../../',import.meta.url);
  const read=async path=>readFile(new URL(path,root));
  const details=await read('docs/evidence/s3-09-bo3-gap-details.json');
  for(const [scope,nMaps,nUses] of [['wallachia',6,81],['four-edition',24,188]]) {
    const r=JSON.parse(await read('docs/evidence/s3-09-bo3-gap-import-'+scope+'.json'));
    assert.equal(r.detailsSha256,createHash('sha256').update(details).digest('hex'));
    const reviewed=JSON.parse(details).assessments.filter(m=>m.contexts.some(c=>c.scope===scope));
    assert.deepEqual(r.requested,reviewed.map(m=>m.matchId));
    assert.equal(r.requested.length,nMaps);
    assert.equal(r.uses.length,nUses);
    const key=u=>[u.matchId,u.series,u.account].join('/');
    assert.deepEqual(r.uses.map(key).sort(),reviewed.flatMap(m=>m.contexts.find(c=>c.scope===scope).uses
      .map(u=>key({...u,matchId:m.matchId}))).sort());
    assert.deepEqual([...r.imported.accepted,...r.imported.declined.map(m=>m.id)].sort(),r.requested.toSorted());
    assert.equal(r.imported.duplicatesVerified,r.imported.accepted.length);
    assert(r.uses.every(u=>!u.used || r.eligible.includes(u.matchId)));
    for(const k of ['artifacts','predictions']) assert.equal(r.sourceBeforeAndAfter[k],r.copyAfter[k]);
    assert.equal(r.activated,false);
  }
});
