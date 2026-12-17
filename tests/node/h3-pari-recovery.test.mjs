import assert from 'node:assert/strict';
import test from 'node:test';
import {sidesFromReceipt, checkHistory} from '../../tools/research/recover-h3-pari-h2.mjs';

test('native sides move together with verified numeric accounts and heroes', () => {
  const players = Array.from({length:10}, (_,i) => [String(i+1), i+11]);
  const accounts = new Map(players.map(([id]) => [id, new Set(['5'+id])]));
  const [a,b] = sidesFromReceipt(players,accounts,'radiant');
  assert.deepEqual(sidesFromReceipt(players,accounts,'dire'), [b,a]);
  assert.deepEqual(b[0],{accountId:'6',playerId:'56',heroId:16});
  assert.throws(() => sidesFromReceipt(players,accounts,null));
  assert.throws(() => sidesFromReceipt(players.slice(1),accounts,'dire'));
  assert.throws(() => sidesFromReceipt([...players.slice(0,9),['10',11]],accounts,'dire'),/duplicate_heroId/);
  accounts.set('1',new Set(['52']));
  assert.throws(() => sidesFromReceipt(players,accounts,'dire'),/duplicate_playerId/);
  accounts.get('1').add('51');
  assert.throws(() => sidesFromReceipt(players,accounts,'dire'),/ambiguous_or_unknown_account/);
  accounts.delete('1');
  assert.throws(() => sidesFromReceipt(players,accounts,'dire'),/ambiguous_or_unknown_account/);
});

test('supplemental H2 never consumes siblings, other new targets or outcomes at cutoff', () => {
  const target = {matchId:'3', startedAtUs:'100'};
  function check(ids, changes={}) {
    const donor = {startedAtUs:'1',completedAtUs:'99',seriesKey:'opendota:44',isPro:true,...changes};
    checkHistory(ids,new Map(ids.map(id => [id,donor])),target,'45',new Set(['2','3']));
  }
  check(['1']);
  assert.throws(() => check(['1','1']));
  for (const id of ['2','3']) assert.throws(() => check([id]),/invalid_history/);
  for (const seriesKey of ['["opendota","45"]','opendota:45']) {
    assert.throws(() => check(['1'],{seriesKey}),/sibling_leak/);
  }
  for (const changes of [{isPro:false},{startedAtUs:'99'},{startedAtUs:'100'},{completedAtUs:'100'},{completedAtUs:'101'}]) {
    assert.throws(() => check(['1'],changes),/invalid_history/);
  }
});
