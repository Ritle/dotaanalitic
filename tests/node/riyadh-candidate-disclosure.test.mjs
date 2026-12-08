import test from 'node:test';
import assert from 'node:assert/strict';
import {remainingPanel} from '../../tools/research/riyadh-candidate-disclosure.mjs';
import {impact} from '../../tools/research/arlington-candidate-disclosure.mjs';

const rows=['1','2','3'].map(meetingId=>({meetingId,possible:true}));
const first={coverage:{total:impact(rows,['1'])}};

test('replays exclusions once while preserving denominator and original panel',()=>{
  const afterFirst=remainingPanel(rows,[first]);
  const second={coverage:{total:impact(afterFirst,['2'])}};
  assert.deepEqual(remainingPanel(rows,[first,second]).map(r=>r.possible),[false,false,true]);
  assert(rows.every(r=>r.possible));
});

test('rejects repeated or out-of-order receipts',()=>{
  assert.throws(()=>remainingPanel(rows,[first,first]));
  const second={coverage:{total:impact(remainingPanel(rows,[first]),['2'])}};
  assert.throws(()=>remainingPanel(rows,[second,first]));
});
