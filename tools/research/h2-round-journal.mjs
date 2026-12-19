/** Disposable PostgreSQL rehearsal only. Never install tables in an application or registry database. */
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {bindRound,freezeRounds,roundPublication} from './rehearse-h2-rounds.mjs';

export function localTestUrl(value) {
  assert(typeof value==='string' && URL.canParse(value),'local_postgres_required');
  const url=new URL(value);
  assert(['postgres:','postgresql:'].includes(url.protocol) &&
    ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && !url.search && !url.hash,'local_postgres_required');
  return url;
}

async function checkDatabase(client) {
  assert(client instanceof pg.Client,'dedicated_client_required');
  const {rows:[db]}=await client.query('SELECT current_database() AS name, host(inet_server_addr()) AS address');
  assert(/^h2_rounds_test_[a-f0-9]{32}$/.test(db.name) && ['127.0.0.1','::1'].includes(db.address),
    'isolated_round_database_required');
}

// One chain per scratch database. Lock before the read so a waiting writer sees the committed winner.
async function write(client,action) {
  await checkDatabase(client);
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('h2_round_events'),1)");
    const result=await action();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

const install=`
  CREATE TABLE public.h2_round_events (
    revision integer PRIMARY KEY CHECK (revision BETWEEN 0 AND 300),
    previous text UNIQUE NULLS NOT DISTINCT REFERENCES public.h2_round_events(sha),
    sha text UNIQUE NOT NULL CHECK (sha ~ '^[0-9a-f]{64}$'),
    recorded text NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    input jsonb NOT NULL CHECK (input @> '{"syntheticOnly":true}'),
    CHECK ((revision=0)=(previous IS NULL))
  );
  CREATE FUNCTION public.reject_round_change() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'immutable_round_journal'; END $$;
  CREATE TRIGGER immutable_events BEFORE UPDATE OR DELETE OR TRUNCATE ON public.h2_round_events
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_round_change();
`;

async function save(client,head,input) {
  await client.query(`INSERT INTO public.h2_round_events (revision,previous,sha,recorded,input)
    VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [head.publications.length,head.previousSha256,head.fingerprint,head.recordedAt,JSON.stringify(input)]);
}

// Rebuild the entire receipt from strict source inputs. A trusted checkpoint detects a truncated tail.
export function replayRounds(rows,rootSha,checkpoint) {
  assert(rows.length && rows[0].sha===rootSha,'unexpected_round_root');
  let head;
  for (const [i,row] of rows.entries()) {
    assert(row.revision===i && row.previous===(head?.fingerprint??null),'broken_round_chain');
    head=i===0 ? freezeRounds(row.input,row.recorded) : bindRound(head,head.fingerprint,row.input,row.recorded);
    assert(head.fingerprint===row.sha && head.publications.length===i,'round_replay_mismatch');
  }
  assert(rows.some(row=>row.sha===checkpoint),'unknown_checkpoint');
  return head;
}

async function read(client,rootSha,checkpoint) {
  const {rows}=await client.query('SELECT revision,previous,sha,recorded,input FROM public.h2_round_events ORDER BY revision');
  return replayRounds(rows,rootSha,checkpoint);
}

export async function restoreRounds(client,rootSha,checkpoint) {
  await checkDatabase(client);
  return read(client,rootSha,checkpoint);
}

export async function createRoundJournal(client,plan,recordedAt) {
  const root=freezeRounds(plan,recordedAt);
  return write(client,async()=>{
    const {rows:[{exists}]}=await client.query("SELECT to_regclass('public.h2_round_events') IS NOT NULL AS exists");
    if (exists) return read(client,root.fingerprint,root.fingerprint);
    await client.query(install);
    await save(client,root,root.plan);
    return root;
  });
}

export async function appendRound(client,rootSha,expectedHead,input,recordedAt) {
  const {batch,digest}=roundPublication(input);
  return write(client,async()=>{
    const head=await read(client,rootSha,expectedHead);
    const prior=head.publications.find(p=>p.editionId===batch.editionId && p.round===batch.round);
    if (prior) {
      // A retry after a lost reply must also work if subsequent rounds have been committed.
      assert.equal(prior.digest,digest,'round_already_bound');
      return {status:'replayed',head};
    }
    assert.equal(head.fingerprint,expectedHead,'stale_round_head');
    const next=bindRound(head,expectedHead,batch,recordedAt);
    await save(client,next,batch);
    return {status:'appended',head:next};
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [mode,root,checkpoint,...extra]=process.argv.slice(2);
  assert(mode==='restore' && root && checkpoint && !extra.length,'usage: restore ROOT_SHA CHECKPOINT_SHA');
  const client=new pg.Client({connectionString:localTestUrl(process.env.H2_TEST_DATABASE_URL).href});
  await client.connect();
  try {
    const head=await restoreRounds(client,root,checkpoint);
    console.log(JSON.stringify({syntheticOnly:head.syntheticOnly,revision:head.publications.length,
      head:head.fingerprint,pendingSeries:head.pendingSeries,
      registrationPerformed:head.registrationPerformed,scoringAllowed:head.scoringAllowed}));
  } finally { await client.end(); }
}
