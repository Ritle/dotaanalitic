import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import pg from 'pg';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {freezeRounds,bindRound} from '../../tools/research/rehearse-h2-rounds.mjs';
import {createRoundJournal,appendRound,restoreRounds,replayRounds,localTestUrl} from '../../tools/research/h2-round-journal.mjs';

const root=freezeRounds(roundFixture(),freezeAt);
const pin=root.fingerprint;
function chain() {
  let head=root;
  const rows=[{revision:0,previous:null,sha:pin,recorded:freezeAt,input:root.plan}];
  for (const i of [0,1]) for (let n=1;n<=5;n++) {
    const input=publication(i,n);
    head=bindRound(head,head.fingerprint,input,input.observedAt);
    rows.push({revision:rows.length,previous:head.previousSha256,sha:head.fingerprint,recorded:head.recordedAt,input});
  }
  return {rows,head};
}

test('replay checks the pinned root, every link and the last acknowledged receipt',()=>{
  const {rows,head}=chain();
  assert.deepEqual(replayRounds(rows,pin,head.fingerprint),head);
  assert.throws(()=>replayRounds([],pin,pin));
  assert.throws(()=>replayRounds(rows,'a'.repeat(64),head.fingerprint));
  assert.throws(()=>replayRounds(rows.slice(0,-1),pin,head.fingerprint),/unknown_checkpoint/);
  for (const mutate of [
    r=>r.splice(3,1),r=>r.reverse(),r=>r.push(r.at(-1)),r=>r[2].previous=pin,
    r=>r[3].sha=pin,r=>r[2].input.meetings.pop(),r=>r[3].input.slots[0].winnerId='42',
    r=>r[1].recorded=freezeAt,r=>r[0].input.exclusions.shared.mapIds.push('9'),
  ]) {
    const changed=structuredClone(rows);
    mutate(changed);
    assert.throws(()=>replayRounds(changed,pin,pin));
  }
});

test('the rehearsal never accepts a remote URL or connection overrides',()=>{
  for (const url of ['postgres://example.org/db','postgres://127.0.0.1/db?host=example.org',
    'postgres://127.0.0.1/db#fragment','https://localhost/db']) {
    assert.throws(()=>localTestUrl(url));
  }
});

const adminUrl=process.env.H2_TEST_DATABASE_URL;
test('two operators contend for a single revision, retry and restore in a fresh Node process',
  {skip:!adminUrl},async()=>{
    const url=localTestUrl(adminUrl);
    const dbName='h2_rounds_test_'+randomUUID().replaceAll('-','');
    const admin=new pg.Client({connectionString:url.href});
    await admin.connect();
    let created=false;
    const clients=[];
    async function connect() {
      const client=new pg.Client({connectionString:url.href});
      await client.connect();
      clients.push(client);
      return client;
    }
    try {
      await assert.rejects(createRoundJournal(admin,root.plan,freezeAt),/isolated_round_database_required/);
      await admin.query('CREATE DATABASE '+dbName);
      created=true;
      url.pathname='/'+dbName;
      const a=await connect(), b=await connect();
      const initial=await Promise.all([a,b].map(client=>createRoundJournal(client,root.plan,freezeAt)));
      assert.deepEqual(initial,[root,root]);
      const replacement=roundFixture();
      replacement.exclusions.pc2.mapIds.push('9');
      await assert.rejects(createRoundJournal(b,replacement,freezeAt),/unexpected_round_root/);
      const send=(client,parent,batch,time=batch.observedAt)=>appendRound(client,pin,parent,batch,time);
      const first=publication(0,1);
      const same=await Promise.all([send(a,pin,first),send(b,pin,first)]);
      assert.deepEqual(same.map(x=>x.status).sort(),['appended','replayed']);
      assert.deepEqual(same[0].head,same[1].head);
      const ack=same[0].head.fingerprint;
      const second=publication(0,2),other=structuredClone(second);
      other.slots[0].meetingId=other.meetings[0].matchId='9999';
      const results=await Promise.allSettled([send(a,ack,second),send(b,ack,other)]);
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
      assert.match(results.find(r=>r.status==='rejected').reason.message,/round_already_bound/);
      const winner=results.find(r=>r.status==='fulfilled').value.head;
      assert.deepEqual(await restoreRounds(b,pin,winner.fingerprint),winner);
      assert.equal((await a.query('SELECT count(*)::int AS n FROM public.h2_round_events')).rows[0].n,3);
      await assert.rejects(send(a,ack,publication(0,3)),/stale_round_head/);
      const retry=await send(b,pin,first);
      assert.equal(retry.status,'replayed');
      assert.deepEqual(retry.head,winner);
      const repoll={...first,observedAt:'2027-01-10T11:00:00.000Z',meetings:[...first.meetings].reverse()};
      assert.deepEqual(await send(a,pin,repoll),retry);
      const third=publication(0,3);
      await assert.rejects(send(a,winner.fingerprint,{...third,score:[2,0]}));
      // Force a failure after the INSERT, before the writer can acknowledge the revision.
      await a.query(`
        CREATE FUNCTION public.fail_round_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic_insert_failure'; END $$;
        CREATE TRIGGER fail_after_insert AFTER INSERT ON public.h2_round_events
          FOR EACH STATEMENT EXECUTE FUNCTION public.fail_round_insert();
      `);
      await assert.rejects(send(b,winner.fingerprint,third),/synthetic_insert_failure/);
      await a.query('DROP TRIGGER fail_after_insert ON public.h2_round_events');
      assert.deepEqual(await restoreRounds(a,pin,winner.fingerprint),winner);
      assert.deepEqual(await restoreRounds(b,pin,winner.fingerprint),winner);
      for (const statement of ['UPDATE public.h2_round_events SET revision=revision',
        'DELETE FROM public.h2_round_events','TRUNCATE public.h2_round_events']) {
        await assert.rejects(a.query(statement),/immutable_round_journal/);
      }
      await Promise.all(clients.splice(0).map(client=>client.end()));
      const {stdout}=await promisify(execFile)(process.execPath,[
        'tools/research/h2-round-journal.mjs','restore',pin,winner.fingerprint,
      ],{cwd:new URL('../../',import.meta.url),windowsHide:true,env:{...process.env,H2_TEST_DATABASE_URL:url.href}});
      assert.deepEqual(JSON.parse(stdout),{syntheticOnly:true,revision:2,head:winner.fingerprint,pendingSeries:22,
        registrationPerformed:false,scoringAllowed:false});
      const fresh=await connect();
      let head=await restoreRounds(fresh,pin,winner.fingerprint);
      for (const i of [0,1]) for (let n=i?1:3;n<=5;n++) {
        const batch=publication(i,n);
        const committed=await send(fresh,head.fingerprint,batch);
        head=bindRound(head,head.fingerprint,batch,batch.observedAt);
        assert.deepEqual(committed.head,head);
      }
      assert.equal(head.pendingSeries,0);
      assert.deepEqual(await restoreRounds(fresh,pin,head.fingerprint),head);
    } finally {
      await Promise.all(clients.map(client=>client.end()));
      try { if (created) await admin.query('DROP DATABASE '+dbName); }
      finally { await admin.end(); }
    }
  });
