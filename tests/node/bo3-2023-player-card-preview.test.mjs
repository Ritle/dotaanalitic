import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {validateApplyInput} from '../../tools/research/apply-2023-pc2-player-card-plan.mjs';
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

const ten=Array.from({length:10},(_,i)=>({steam32:String(i+200),nick:'Reviewed '+i}));
const csv=Buffer.from('steam32;nick\n'+ten.map(x=>x.steam32+';'+x.nick).join('\n'));
const reviewedBatch={...plans[0].batch,accounts:ten.map(x=>({accountId:x.steam32,
  steam64:String(76561197960265728n+BigInt(x.steam32)),alias:x.nick}))};
const preview={format:'bo3-2023-pc2-player-card-preview-v1',databaseWrites:0,targetOutcomesRead:false,registrationPerformed:false,
  csv:{path:'docs/bo3-steam-id-review-2023.csv',sha256:createHash('sha256').update(csv).digest('hex')},accounts:ten,
  sources:{dota_analytics_current:{database:'dota_analytics_current',readOnly:true,status:'ready',identityRevision:'501',
    summary:{accounts:10,blocked:[]},plans:[{batch:reviewedBatch,plan:{status:'ready',identityRevision:'501',
      fingerprint:'3'.repeat(64),rows:ten.map(()=>({action:'create',reasons:[]}))}}]}}};

test('apply requires the unchanged ten-row CSV and the main database read-only preview', ()=>{
  assert.equal(validateApplyInput(preview,csv).scope.size,10);
  assert.throws(()=>validateApplyInput(preview,Buffer.concat([csv,Buffer.from(' ')])),/CSV changed/);
  const wrong=structuredClone(preview);
  wrong.sources.dota_analytics_current.database='pc2_epl_playin_bo3';
  assert.throws(()=>validateApplyInput(wrong,csv),/main database/);
});

test('apply rejects a blocked account or a mixed-revision batch before any DB access', ()=>{
  const wrong=structuredClone(preview);
  wrong.sources.dota_analytics_current.plans[0].plan.rows[0].reasons=['conflict'];
  assert.throws(()=>validateApplyInput(wrong,csv),/clean create/);
  wrong.sources.dota_analytics_current.plans[0].plan.rows[0].reasons=[];
  wrong.sources.dota_analytics_current.plans[0].plan.identityRevision='502';
  assert.throws(()=>validateApplyInput(wrong,csv),/clean create/);
});
