import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {prepareArchivedProfile} from './prepare-archived-history-profile.mjs';

const account='6001',fetchedAt='2026-01-03T08:30:00.000Z',reviewedAt='2026-01-03T09:00:00.000Z';
const digest=value=>createHash('sha256').update(value).digest('hex');
const rawBody=JSON.stringify({profile:{account_id:6001,steamid:String(76561197960265728n+6001n),personaname:'Example'}});
const source={endpoint:'/players/'+account,fetchedAt,payloadSha256:digest(rawBody)};
const saved={rawBody,source};
const plan={accountId:account,reasons:[],fingerprint:'a'.repeat(64)};
const input=(profile=saved,preview=plan)=>({sources:{reviewedAt,profiles:{[account]:profile}},plans:{[account]:preview}});

test('preserves the original fetch and review timestamps for the provision command',()=>{
  const {capture,selection}=prepareArchivedProfile(input(),account);
  assert.equal(capture.observation.source.fetchedAt,fetchedAt);
  assert.equal(capture.observation.source.knownAt,null);
  assert.equal(capture.observation.source.payloadSha256,digest(rawBody));
  assert.equal(selection.reviewedAt,reviewedAt);
});

test('rejects a conflicting preview, a mismatched account, and a tampered body',()=>{
  assert.throws(()=>prepareArchivedProfile(input(saved,{...plan,reasons:['CONFLICT']}),account));
  assert.throws(()=>prepareArchivedProfile(input({...saved,source:{...source,endpoint:'/players/6002'}}),account));
  assert.throws(()=>prepareArchivedProfile(input({...saved,rawBody:rawBody+' '}),account));
  const edited=rawBody.replace('6001','6002');
  assert.throws(()=>prepareArchivedProfile(input({rawBody:edited,source:{...source,payloadSha256:digest(edited)}}),account));
  const mismatchedSteam64=rawBody.replace(String(76561197960265728n+6001n),String(76561197960265728n+6002n));
  assert.throws(()=>prepareArchivedProfile(input({
    rawBody:mismatchedSteam64,source:{...source,payloadSha256:digest(mismatchedSteam64)}
  }),account));
});
