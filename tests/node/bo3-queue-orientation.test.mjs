import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { orderByProvider, verifyLineup } from '../../tools/research/bo3-queue-orientation.mjs';

test('numeric OpenDota order preserves the team probability, winner and tie even for bigint IDs',()=>{
  const r={seriesId:'1',edition:'2',teamAId:'9007199254740993',teamBId:'9007199254740992',
    after:0.875,before:0.5,teamAWon:true};
  const n=orderByProvider(r);
  assert.equal(n.swapped,true);assert.equal(n.teamAId,r.teamBId);
  assert.equal(n.after,0.125);assert.equal(n.before,0.5);assert.equal(n.teamAWon,false);
  assert.deepEqual(orderByProvider(n),{...n,swapped:false});
  assert.equal(orderByProvider({...r,teamAId:'9',teamBId:'10'}).swapped,false);
  for(const id of ['0','03',r.teamBId]) assert.throws(()=>orderByProvider({...r,teamAId:id}));
});

test('first-map sides must agree with all ten frozen account IDs even when A was Dire',()=>{
  const slots=[0,1,2,3,4,128,129,130,131,132].map((s,i)=>[s,String(i+1)]);
  const players=slots.map(p=>({accountId:p[1]}));
  const first={match_id:'7',start_time:10,radiant_team_id:'88',dire_team_id:'22'};
  const scenario={targetMatchId:'7',cutoffAtUs:'10000000',teamA:players.slice(5),teamB:players.slice(0,5)};
  const row={teamAId:'22',teamBId:'88',scenario};
  verifyLineup(row,first,slots);
  assert.throws(()=>verifyLineup(row,{...first,radiant_team_id:'22',dire_team_id:'88'},slots));
  assert.throws(()=>verifyLineup(row,{...first,start_time:11},slots));
  assert.throws(()=>verifyLineup(row,first,slots.slice(1)));
});

test('normalized evidence reproduces each team probability and every outcome from the frozen comparator',async()=>{
  const load=async name=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-queue-'+name+'.json',import.meta.url)));
  const q=await load('quality'),result=await load('orientation');
  const lookup=new Map(q.rows.map(r=>[r.seriesId,r]));
  assert.deepEqual(result.rows.map(r=>r.seriesId).sort(),[...lookup.keys()].sort());
  for(const row of result.rows) {
    const old=lookup.get(row.seriesId),side=row.teamAId===old.teamAId;
    assert(BigInt(row.teamAId)<BigInt(row.teamBId));
    assert.equal(row.teamAWon,side?old.teamAWon:!old.teamAWon);
    for(const k of ['before','after']) assert.equal(row[k],side?old[k]:1-old[k]);
  }
  for(const version of ['before','after']) {
    const metrics=result.pooled[version];
    assert.equal(metrics.correct,q.paired[version].correct);
    assert(Math.abs(metrics.brier-q.paired[version].brier)<1e-12);
    assert(Math.abs(metrics.logLoss-q.paired[version].logLoss)<1e-12);
  }
});
