import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {numericReviews,scopedBindings} from '../../tools/research/bo5-finalist-accounts.mjs';

const fetchedAt='2026-01-01T00:00:00.000Z', reviewedAt='2026-01-02T00:00:00.000Z';
function observation(endpoint,data) {
  const rawBody=JSON.stringify(data);
  return {rawBody,source:{endpoint,fetchedAt,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
const player=id=>({account_id:id,steamid:String(76561197960265728n+BigInt(id)),name:'same'});
const registry=observation('/proPlayers',[player(12)]);
const profile=data=>observation('/players/13',{profile:data});

test('binds registry and profile by numeric IDs with distinct capture times from series time',()=>{
  const result=numericReviews(['12','13'],{registry,profiles:{13:profile(player(13))},reviewedAt});
  assert.equal(result.get('12').policyVersion,'reviewed-current-accounts-v1');
  assert.equal(result.get('13').policyVersion,'reviewed-current-profile-v1');
  assert.equal(result.get('13').source.knownAt,fetchedAt);
  for (const bad of [null,player(14),{...player(13),steamid:player(12).steamid}]) {
    assert(!numericReviews(['13'],{registry,profiles:{13:profile(bad)},reviewedAt}).has('13'));
  }
  assert.throws(()=>numericReviews(['13'],{registry,profiles:{},reviewedAt}));
});

test('prevents merges across the frozen registry and new proposals, and preserves conflicts',()=>{
  const decision=(account,playerId,reasons=[])=>({account,batch:{source:{url:'checked',knownAt:fetchedAt},
    accounts:[{alias:'same'}]},plan:{accountId:account,playerId,reasons}});
  const original={'1':'41'};
  const results=scopedBindings(original,[decision('2','41'),decision('3','42'),decision('4','42'),
    decision('5',null,['NUMERIC_MISMATCH']),decision('6',null),decision('7','49'),
    {account:'8',batch:null,plan:null}]);
  assert.deepEqual(results.bindings,{'1':'41','6':'steam:6','7':'49'});
  assert.deepEqual(original,{'1':'41'});
  assert.equal(results.rows.at(-1).status,'no_numeric_proof');
  assert.throws(()=>scopedBindings(original,[decision('1',null)]));
  assert.throws(()=>scopedBindings(original,[decision('5',null),decision('5',null)]));
});
