import assert from 'node:assert/strict';
import test from 'node:test';
import {compareReference} from '../../tools/research/check-h3-position-references.mjs';

function fixture() {
  const players = Array.from({length:10}, (_, i) => ({
    slot:i < 5 ? i : 128+i-5, accountId:String(100+i), heroId:1+i, role:i%5+1
  }));
  const map = {startedAt:new Date(1000000).toISOString(), members:structuredClone(players)};
  const meta = {sourceSeriesId:'2',completedAt:new Date(1600000).toISOString()};
  const predictions = players.map((p,i) => ({role:i < 5 ? p.role : null}));
  const receipt = {id:'9',matchId:'9',seriesId:'2', start:1000, duration:600,players,
    source:{provider:'opendota',endpoint:'/matches/9',payloadSha256:'a'.repeat(64),fetchedAt:new Date(1600001).toISOString()}};
  return {receipt,map,meta,predictions};
}

test('matches native slots across provider ordering and counts only suggested positions', () => {
  const {receipt,map,meta,predictions} = fixture();
  receipt.players.reverse();
  predictions[0].role = 2;
  const result = compareReference(receipt,map,meta,predictions);
  assert.equal(result.compared,5);
  assert.equal(result.correct,4);
});

test('excludes mismatched identities, source provenance and incomplete side positions', () => {
  for (const change of [
    r => { r.players[0].accountId='99'; }, r => { r.players[0].heroId=22; },
    r => { r.players[0].slot=10; }, r => { r.seriesId='99'; },
    r => { r.duration=700; }, r => { r.source.fetchedAt=new Date(1600000).toISOString(); },
    r => { r.source.provider='other'; }, r => { r.source.payloadSha256='invalid'; }
  ]) {
    const {receipt,map,meta,predictions} = fixture();
    change(receipt);
    assert.deepEqual(compareReference(receipt,map,meta,predictions),{id:'9',reason:'context_conflict'});
  }
  const {receipt,map,meta,predictions} = fixture();
  receipt.players[1].role = 1;
  assert.deepEqual(compareReference(receipt,map,meta,predictions),{id:'9',reason:'reference_incomplete'});
  assert.deepEqual(compareReference({id:'9'},map,meta,predictions),{id:'9',reason:'reference_incomplete'});
  assert.deepEqual(compareReference({id:'9',reason:'budget_stop'},map,meta,predictions),{id:'9',reason:'budget_stop'});
});
