import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { audit } from '../../tools/research/bo3-essence-prematch.mjs';

const { input, result } = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-essence-prematch.json', import.meta.url)));

test('first-map forecast has ten prior verified links and ten matching participants', () => {
  assert.deepEqual(audit(input),result);
  assert.deepEqual(result.matched.map(t=>t.matchedAccounts),[5,5]);
  assert.equal(result.issuedBo3Forecasts,0);
});

test('arrival at actual start and late identity evidence invalidate early evidence', () => {
  const late=structuredClone(input);
  late.local.issuedAt=result.firstStart;
  assert.throws(()=>audit(late));
  const link=structuredClone(input);
  link.local.links[0].fetchedAt=result.firstStart;
  assert.throws(()=>audit(link));
});

test('accounts switching sides reduce the count for each team', () => {
  const swapped=structuredClone(input);
  const [a,b]=[swapped.first[0],swapped.first[5]];
  [a.account_id,b.account_id]=[b.account_id,a.account_id];
  assert.deepEqual(audit(swapped).matched.map(t=>t.matchedAccounts),[4,4]);
});

test('rejects duplicate participants, conflicting identities and an incomplete series', () => {
  for(const change of [
    x=>{x.first[0].account_id=x.first[1].account_id;},
    x=>{x.local.links.push({...x.local.links[0],accountId:'1234'});},
    x=>{x.valve.node.mapIds.splice(1,1);},
  ]){
    const invalid=structuredClone(input);
    change(invalid);
    assert.throws(()=>audit(invalid));
  }
});
