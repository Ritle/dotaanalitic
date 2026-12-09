import assert from 'node:assert/strict';
import {id,sha} from './exposure-ledger-core.mjs';

const candidateId='player-history-weighted-elo-bo3-v1';
function digest(value) {
  assert(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'invalid_sha256');
  return value;
}
function clock(value) {
  assert(typeof value==='string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString()===value,'invalid_utc_clock');
  return value;
}
function historyDigest(bytes) {
  assert(Buffer.isBuffer(bytes),'history_bytes_required');
  return sha(bytes);
}

// This rehearsal has no production schema, scorer, provider calls, or probability storage.
export async function openBo3WindowRehearsal(client) {
  await client.query(
    'CREATE TEMP TABLE bo3_rehearsal_registration ('+
    ' window_id text PRIMARY KEY, sha text NOT NULL UNIQUE, at timestamptz NOT NULL,'+
    ' text text NOT NULL CHECK(sha=encode(sha256(convert_to(text,\'UTF8\')),\'hex\')));'+
    'CREATE TEMP TABLE bo3_rehearsal_schedule ('+
    ' window_id text NOT NULL REFERENCES pg_temp.bo3_rehearsal_registration(window_id), fixture bigint NOT NULL,'+
    ' observed_at timestamptz NOT NULL, scheduled_at timestamptz NOT NULL, closed boolean NOT NULL,'+
    ' PRIMARY KEY(window_id,fixture,observed_at,scheduled_at,closed));'+
    'CREATE TEMP TABLE bo3_rehearsal_capture ('+
    ' window_id text NOT NULL REFERENCES pg_temp.bo3_rehearsal_registration(window_id), fixture bigint NOT NULL,'+
    ' input_sha text NOT NULL, schedule_at timestamptz NOT NULL, observed_at timestamptz NOT NULL,'+
    ' at timestamptz NOT NULL, deadline timestamptz NOT NULL CHECK(at<deadline), PRIMARY KEY(window_id,fixture))'
  );

  const load=async window=>(await client.query(
    'SELECT * FROM pg_temp.bo3_rehearsal_registration WHERE window_id=$1',[window])).rows[0];
  const formatRegistration=r=>({syntheticOnly:true,deployable:false,sha256:r.sha,
    storedAt:r.at.toISOString(),historySha256:JSON.parse(r.text).historySha256});

  async function register(window,manifest,historyBytes) {
    assert.equal(manifest.syntheticOnly,true,'synthetic_only');
    assert.match(window,/^[a-z0-9-]{1,60}$/);
    assert.equal(manifest.candidate,candidateId,'invalid_candidate');
    assert.equal(digest(manifest.historySha256),historyDigest(historyBytes),'history_sha_mismatch');
    let synthetic=false;
    try{synthetic=JSON.parse(historyBytes).syntheticOnly===true;}catch{}
    assert(synthetic,'synthetic_history_required');
    assert(Array.isArray(manifest.slots)&&manifest.slots.length>0&&manifest.slots.length<=500,'invalid_slots');
    const slots=manifest.slots.map(({fixtureId,scheduledAt})=>({fixtureId:id(fixtureId),scheduledAt:clock(scheduledAt)}))
      .sort((a,b)=>a.fixtureId.localeCompare(b.fixtureId));
    assert.equal(new Set(slots.map(r=>r.fixtureId)).size,slots.length,'duplicate_fixture');
    const historyCutoff=clock(manifest.historyCutoff);
    const earliest=slots.map(r=>r.scheduledAt).reduce((a,b)=>a<b?a:b);
    const text=JSON.stringify({format:'synthetic-bo3-window-rehearsal-v1',window,syntheticOnly:true,
      candidate:candidateId,historySha256:manifest.historySha256,historyCutoff,slots});
    const digestOfRegistration=sha(text);
    const prior=await load(window);
    if (prior) {
      assert.equal(prior.sha,digestOfRegistration,'registration_conflict');
      return formatRegistration(prior);
    }
    const {rows:[saved]}=await client.query(
      'WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS at) '+
      'INSERT INTO pg_temp.bo3_rehearsal_registration(window_id,sha,at,text) '+
      'SELECT $1,$2,at,$3 FROM clock WHERE $4::timestamptz<at AND at<$5::timestamptz RETURNING *',
      [window,digestOfRegistration,text,historyCutoff,earliest]);
    assert(saved,'registration_time_closed');
    return formatRegistration(saved);
  }

  async function find(window,fixtureId) {
    return (await client.query(
      'SELECT c.*,r.sha AS registration_sha,r.text AS registration_text '+
      'FROM pg_temp.bo3_rehearsal_capture c JOIN pg_temp.bo3_rehearsal_registration r USING (window_id) '+
      'WHERE c.window_id=$1 AND c.fixture=$2',[window,id(fixtureId)])).rows[0]??null;
  }
  const formatCapture=row=>({syntheticOnly:true,deployable:false,fixtureId:row.fixture,
    registrationSha256:row.registration_sha,historySha256:JSON.parse(row.registration_text).historySha256,
    inputSha256:row.input_sha,storedAt:row.at.toISOString(),deadline:row.deadline.toISOString()});

  async function commit({window,registrationSha256,fixtureId,historyBytes,schedule,inputSha256}) {
    const registered=await load(window);
    assert(registered,'registration_missing');
    assert.equal(registered.sha,digest(registrationSha256),'registration_sha_mismatch');
    const frozen=JSON.parse(registered.text);
    assert.equal(frozen.historySha256,historyDigest(historyBytes),'history_sha_mismatch');
    const slot=frozen.slots.find(s=>s.fixtureId===id(fixtureId));
    assert(slot,'fixture_not_registered');
    digest(inputSha256);
    const prior=await find(window,fixtureId);
    if (prior) {
      assert.equal(prior.input_sha,inputSha256,'capture_conflict');
      return formatCapture(prior);
    }
    const closed=['running','finished','canceled'].includes(schedule.status);
    assert(schedule.status==='not_started'||closed,'fixture_not_upcoming');
    const observed=clock(schedule.observedAt), scheduled=clock(schedule.scheduledAt);
    // Keep an earlier deadline from a usable observation even if that observation arrived too late
    // to commit. A future-dated observation cannot affect a subsequent attempt.
    await client.query(
      'INSERT INTO pg_temp.bo3_rehearsal_schedule(window_id,fixture,observed_at,scheduled_at,closed) '+
      'SELECT $1,$2,$3,$4,$6 WHERE $3::timestamptz<=clock_timestamp() AND $3::timestamptz>$5::timestamptz '+
      'ON CONFLICT DO NOTHING',[window,fixtureId,observed,scheduled,frozen.historyCutoff,closed]);
    assert(!closed,'fixture_not_upcoming');
    const {rows:[saved]}=await client.query(
      'WITH stamp AS MATERIALIZED(SELECT clock_timestamp() AS at), '+
      ' bound AS (SELECT LEAST($5::timestamptz,$6::timestamptz,min(scheduled_at)) AS deadline, '+
      '                  max(observed_at) AS latest, bool_or(closed) AS closed '+
      '             FROM pg_temp.bo3_rehearsal_schedule WHERE window_id=$1 AND fixture=$2) '+
      'INSERT INTO pg_temp.bo3_rehearsal_capture(window_id,fixture,input_sha,schedule_at,observed_at,at,deadline) '+
      'SELECT $1,$2,$3,$6,$4,stamp.at,bound.deadline FROM stamp CROSS JOIN bound '+
      ' WHERE NOT bound.closed AND $4::timestamptz=bound.latest AND $4::timestamptz<=stamp.at '+
      '   AND $4::timestamptz>$7::timestamptz AND stamp.at<bound.deadline RETURNING *',
      [window,fixtureId,inputSha256,observed,slot.scheduledAt,scheduled,frozen.historyCutoff]);
    assert(saved,'capture_time_closed');
    return formatCapture({...saved,registration_sha:registered.sha,registration_text:registered.text});
  }

  return {register,commit,read:async (window,fixtureId)=>{
    const row=await find(window,fixtureId);
    return row?formatCapture(row):null;
  }};
}
