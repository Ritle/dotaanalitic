import assert from 'node:assert/strict';
import test from 'node:test';
import {beforeFinal} from '../../tools/research/bo5-blast6-elo.mjs';

const cutoff=100n, ids=new Set(['4','5']), series=new Set(['opendota:6','opendota:7']);
const valid={matchId:'1',seriesKey:'opendota:2',startedAtUs:'25',completedAtUs:'99'};

test('accepts only mapped events strictly before the cutoff and outside both fragments',()=>{
  assert(beforeFinal(valid,cutoff,ids,series));
  for(const change of [{matchId:'4'},{matchId:'5'},{seriesKey:'opendota:6'},{seriesKey:'opendota:7'},
    {completedAtUs:'100'},{completedAtUs:'101'},{startedAtUs:'100'}]) {
    assert.equal(beforeFinal({...valid,...change},cutoff,ids,series),false);
  }
});
