import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import pg from 'pg';
import {openBo3WindowRehearsal} from './bo3-window-rehearsal.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const history=Buffer.from(JSON.stringify({syntheticOnly:true,maps:[{id:'100'}]}));
const changed=Buffer.from(JSON.stringify({syntheticOnly:true,maps:[{id:'101'}]}));
const clock=async client=>(await client.query('SELECT clock_timestamp() AS at')).rows[0].at.getTime();
const iso=ms=>new Date(ms).toISOString();

test('BO3 registration and forecast deadline in PostgreSQL (synthetic only)',async t=>{
  const url=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!url.searchParams.has('host')&&!url.searchParams.has('options'));
  url.pathname='/postgres';
  const client=new pg.Client({connectionString:url.href});
  await client.connect();
  try {
    const ledger=await openBo3WindowRehearsal(client);
    const now=await clock(client);
    const candidate='player-history-weighted-elo-bo3-v1';
    const makeSlot=(fixtureId,delta=60000)=>({fixtureId,scheduledAt:iso(now+delta)});
    const manifest={syntheticOnly:true,candidate,historySha256:sha(history),historyCutoff:iso(now-100000),
      slots:[makeSlot('41'),makeSlot('42'),makeSlot('43'),makeSlot('44',3000),makeSlot('45'),makeSlot('46'),makeSlot('47')]};
    const register=async input=>ledger.register('rehearsal-a',input,history);
    const fill=async (receipt,slot,overrides={})=>ledger.commit({window:'rehearsal-a',registrationSha256:receipt.sha256,
      fixtureId:slot.fixtureId,historyBytes:history,schedule:{status:'not_started',observedAt:iso(await clock(client)),
      scheduledAt:slot.scheduledAt},inputSha256:sha('synthetic frozen inputs'),...overrides});
    let receipt;
    await t.test('rejects mismatched history and a cutoff that was not yet frozen',async()=>{
      await assert.rejects(register({...manifest,historySha256:sha(changed)}),/history_sha_mismatch/);
      await assert.rejects(register({...manifest,historyCutoff:iso(now+60000)}),/registration_time_closed/);
      await assert.rejects(ledger.register('real', {...manifest,syntheticOnly:false},history),/synthetic_only/);
      await assert.rejects(ledger.register('real', {...manifest,historySha256:sha('not a fixture')},Buffer.from('not a fixture')),/synthetic_history_required/);
    });
    await t.test('pins the exact manifest and replays without a new registration time',async()=>{
      receipt=await register(manifest);
      assert.equal(receipt.historySha256,sha(history));
      assert.deepEqual(await register(manifest),receipt);
      await assert.rejects(ledger.register('rehearsal-a',{...manifest,historySha256:sha(changed)},changed),/registration_conflict/);
      await assert.rejects(register({...manifest,slots:[makeSlot('99')]}),/registration_conflict/);
    });
    await t.test('a forecast must use the registered history, scope and receipt',async()=>{
      const slot=manifest.slots[0];
      await assert.rejects(fill(receipt,slot,{historyBytes:changed}),/history_sha_mismatch/);
      await assert.rejects(fill(receipt,slot,{registrationSha256:sha('other registration')}),/registration_sha_mismatch/);
      await assert.rejects(fill(receipt,makeSlot('99')),/fixture_not_registered/);
    });
    await t.test('accepts one timely commitment and refuses conflicting input revisions',async()=>{
      const slot=manifest.slots[0];
      const first=await fill(receipt,slot);
      const replay=await fill(receipt,slot);
      assert.deepEqual(replay,first);
      assert.equal(first.historySha256,sha(history));
      assert.equal(first.registrationSha256,receipt.sha256);
      assert(first.storedAt<first.deadline&&first.syntheticOnly&&!first.deployable);
      assert(!('teamAWinProbability' in first));
      await assert.rejects(fill(receipt,slot,{inputSha256:sha('different inputs')}),/capture_conflict/);
    });
    await t.test('rejects late schedule observation, future clock and already started status',async()=>{
      const missed=manifest.slots[1], latest=await clock(client);
      for (const [schedule,expected] of [
        [{status:'not_started',observedAt:iso(latest-100),scheduledAt:iso(latest-200)},/capture_time_closed/],
        [{status:'not_started',observedAt:iso(latest+30000),scheduledAt:missed.scheduledAt},/capture_time_closed/],
        [{status:'running',observedAt:iso(latest),scheduledAt:missed.scheduledAt},/fixture_not_upcoming/],
      ]) await assert.rejects(fill(receipt,missed,{schedule}),expected);
      assert.equal(await ledger.read('rehearsal-a',missed.fixtureId),null);
    });
    await t.test('a later postponement cannot reopen the elapsed original deadline, even with an early observation',async()=>{
      const soon=manifest.slots[3];
      await client.query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM $1::timestamptz-clock_timestamp()))+0.02)",[soon.scheduledAt]);
      await assert.rejects(fill(receipt,soon,{schedule:{status:'not_started',observedAt:iso(now+2500),scheduledAt:iso(now+120000)}}),/capture_time_closed/);
      assert.equal(await ledger.read('rehearsal-a',soon.fixtureId),null);
      assert.deepEqual(await register(manifest),receipt);
    });
    await t.test('an earlier current deadline is enforced and registration cannot happen at a past start',async()=>{
      const slot=manifest.slots[2], latest=await clock(client);
      await assert.rejects(fill(receipt,slot,{schedule:{status:'not_started',observedAt:iso(latest-100),scheduledAt:iso(latest-50)}}),/capture_time_closed/);
      assert.equal(await ledger.read('rehearsal-a',slot.fixtureId),null);
      await assert.rejects(ledger.register('rehearsal-late',{...manifest,slots:[makeSlot('90',0)]},history),/registration_time_closed/);
    });
    await t.test('an observed earlier start remains a deadline on a subsequent later update',async()=>{
      const slot=manifest.slots[4], latest=await clock(client);
      const justClosed={status:'not_started',observedAt:iso(latest-100),scheduledAt:iso(latest-50)};
      await assert.rejects(fill(receipt,slot,{schedule:justClosed}),/capture_time_closed/);
      await assert.rejects(fill(receipt,slot,{schedule:{status:'not_started',observedAt:iso(latest),scheduledAt:slot.scheduledAt}}),/capture_time_closed/);
      assert.equal(await ledger.read('rehearsal-a',slot.fixtureId),null);
      const futureObs={...justClosed,observedAt:iso(latest+10000)};
      const other=manifest.slots[5];
      await assert.rejects(fill(receipt,other,{schedule:futureObs}),/capture_time_closed/);
      assert.equal((await fill(receipt,other)).fixtureId,other.fixtureId);
    });
    await t.test('a confirmed early start cannot be reopened by a newer upcoming observation',async()=>{
      const slot=manifest.slots[6], latest=await clock(client);
      assert(latest<Date.parse(slot.scheduledAt));
      await assert.rejects(fill(receipt,slot,{schedule:{status:'running',observedAt:iso(latest-100),
        scheduledAt:slot.scheduledAt}}),/fixture_not_upcoming/);
      await assert.rejects(fill(receipt,slot),/capture_time_closed/);
      assert.equal(await ledger.read('rehearsal-a',slot.fixtureId),null);
    });
    await t.test('no permanent tables or real probabilities were created',async()=>{
      const {rows:[row]}=await client.query("SELECT count(*)::int AS permanent FROM pg_class WHERE relname LIKE 'bo3_rehearsal_%' AND relpersistence <> 't'");
      assert.equal(row.permanent,0);
      assert.equal((await client.query('SELECT count(*)::int AS c FROM pg_temp.bo3_rehearsal_capture')).rows[0].c,2);
    });
  } finally {await client.end();}
});
