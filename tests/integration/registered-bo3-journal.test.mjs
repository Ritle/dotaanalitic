import {expect,test} from 'vitest';
import pg from 'pg';
import {testDatabase} from '../helpers/postgres.ts';
import {frozenSpec} from '../../tools/research/direct-elo-bo3-assessment.mjs';
import {encode,makeFixture,preparePlan,sha} from '../../tools/research/registered-bo3-fixture.mjs';
import {register,terminal} from '../../tools/research/registered-bo3-journal.mjs';

test('immutable registration survives failures; concurrent callers publish one terminal evaluation',async()=>{
  const database=await testDatabase();
  const clients=[new pg.Client({connectionString:database.url}),new pg.Client({connectionString:database.url})];
  try {
    await Promise.all(clients.map(c=>c.connect()));
    const [a,b]=clients,f=makeFixture();
    const plan=preparePlan(f.inventory,f.features,sha(f.outcomes),'a'.repeat(64),await frozenSpec());
    let reads=0,calls=0;
    const labels=async()=>{reads++;return f.outcomes;};
    const calculate=async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,40));return {syntheticOnly:true,status:'insufficient_evidence'};};
    const digest=sha(encode(plan));
    await expect(terminal(a,digest,labels,calculate)).rejects.toThrow(/registration mismatch/);
    expect(reads).toBe(0);
    const registrations=await Promise.all(clients.map(c=>register(c,plan,f.inventory,f.features)));
    expect(registrations.map(r=>r.status).sort()).toEqual(['already_registered','registered']);
    await expect(register(b,{...plan,outcomeSha256:'b'.repeat(64)},f.inventory,f.features)).rejects.toThrow(/already frozen/);
    await expect(terminal(a,digest,labels,async()=>{throw Error('synthetic scorer stopped');})).rejects.toThrow(/stopped/);
    await expect(terminal(b,digest,null,calculate)).rejects.toThrow(/no committed result/);
    const results=await Promise.all(clients.map(c=>terminal(c,digest,labels,calculate)));
    expect(results.map(r=>r.status).sort()).toEqual(['committed','replayed']);
    expect(results[0].reportSha256).toBe(results[1].reportSha256);
    expect(results[0].report.evaluation.status).toBe('insufficient_evidence');
    await expect(terminal(a,digest,async()=>Buffer.from('other labels'),calculate)).rejects.toThrow(/receipt mismatch/);
    expect((await terminal(a,digest,null,calculate)).report).toEqual(results[0].report);
    expect(calls).toBe(1);
  } finally {
    await Promise.all(clients.map(c=>c.end()));
    await database.close();
  }
},90000);
