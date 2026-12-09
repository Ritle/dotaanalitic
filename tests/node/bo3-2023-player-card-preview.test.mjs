import assert from 'node:assert/strict';
import test from 'node:test';
import {matchEvidence,readConfirmedRows} from '../../tools/research/preview-2023-pc2-player-card-plan.mjs';

const at='2026-12-07T18:40:10.410Z';
const plans=[{batch:{schemaVersion:1,policyVersion:'reviewed-current-accounts-v1',reviewedAt:at,
  source:{reportSha256:'1'.repeat(64),payloadSha256:'2'.repeat(64),url:'https://api.opendota.com/api/proPlayers',
    knownAt:at,fetchedAt:at},
  accounts:[{accountId:'102',steam64:String(76561197960265728n+102n),alias:'一'},
    {accountId:'101',steam64:String(76561197960265728n+101n),alias:'Example'}]}}];

test('accepts BOM, CRLF and trailing space without altering Unicode nicknames', ()=>{
  const answers=readConfirmedRows('\uFEFFsteam32;nick\r\n101;Example \r\n102;一 \r\n');
  assert.deepEqual([...answers],[['101','Example'],['102','一']]);
  assert.deepEqual(matchEvidence(answers,plans)[0].accounts.map(x=>x.accountId),['101','102']);
});

test('rejects repeated IDs, empty answers and invalid Steam32', ()=>{
  assert.throws(()=>readConfirmedRows('steam32;nick\n101;Example\n101;Other'),/repeated/);
  assert.throws(()=>readConfirmedRows('steam32;nick\n101; '),/response/);
  assert.throws(()=>readConfirmedRows('steam32;nick\n4294967296;X'),/response/);
});

test('rejects a changed nickname or account scope instead of reusing stale review', ()=>{
  assert.throws(()=>matchEvidence(new Map([['101','Other'],['102','一']]),plans),/disagree/);
  assert.throws(()=>matchEvidence(new Map([['101','Example']]),plans),/scope/);
  assert.throws(()=>matchEvidence(new Map([['101','Example'],['102','一']]),[...plans,...plans]),/repeated/);
});
