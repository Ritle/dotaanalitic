import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceFixture} from '../fixtures/conditional-source-binding.mjs';
import {inspectConditionalSources} from '../../tools/research/conditional-future-source-binding.mjs';
import {evidenceMatches} from '../../tools/research/export-dl31-history.mjs';

test('a second verified account disqualifies history even if that account did not play the map',()=>{
  const {archive} = sourceFixture();
  const observation = archive.identities.find(row=>row.status==='verified');
  archive.identities.push({...observation,observationId:'alternate:1',externalAccountId:'4000000000'});
  const {rows} = inspectConditionalSources(archive);
  assert(rows.some(row=>row.reasons.includes('PLAYER_IDENTITY_UNVERIFIED') && !row.history));
});

test('export cross-checks both orientations, exact source receipt and strict completion cutoff',()=>{
  for (const reverse of [false,true]) {
    const {archive} = sourceFixture();
    if (reverse) [archive.teams[0].canonicalId,archive.teams[1].canonicalId]=['20','10'];
    const row = inspectConditionalSources(archive).rows[0];
    const {receipt,history,target} = row;
    const iso = us=>new Date(Number(BigInt(us)/1000n)).toISOString();
    const outcome = {status:'verified',matchId:row.matchId,outcomeReceiptId:receipt.receiptId,
      teamAId:target.radiantTeamId,teamBId:target.direTeamId,teamAWon:JSON.parse(receipt.rawBody).radiant_win,
      startedAt:iso(history.startedAtUs),completedAt:iso(history.completedAtUs),sourceEvidence:{
        receiptId:receipt.receiptId,payloadSha256:receipt.originalPayloadSha256,
        adapterVersion:receipt.adapterVersion,receiptFetchedAt:receipt.fetchedAt}};
    const cutoff = new Date(Date.parse(outcome.completedAt)+1).toISOString();
    assert(evidenceMatches(row,outcome,cutoff));
    assert(!evidenceMatches(row,outcome,outcome.completedAt));
    assert(!evidenceMatches(row,{...outcome,teamAWon:!outcome.teamAWon},cutoff));
    assert(!evidenceMatches(row,{...outcome,sourceEvidence:{...outcome.sourceEvidence,receiptId:'0'}},cutoff));
    assert(!evidenceMatches({...row,heroHistory:null},outcome,cutoff));
  }
});
