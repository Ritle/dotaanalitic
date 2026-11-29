import assert from 'node:assert/strict';
import test from 'node:test';
import {readStanding} from '../../tools/research/bo5-four-placement-rows.mjs';

const header='Tournament | Organizer | Date | Prize Pool | Location | P# (Number of Participants) | Winner | Runner-up';
const row='Tier 1 | Example | Org | Jan 01–10, 2020 | $1,000 | City | 12 | B | A';
const read=(h,r)=>readStanding(h,r,'Example','2020',['A','B']);
test('reads the archived placement order independently of the supplied finalist pair',()=>{
  assert.equal(read(header,row).winner,'B');
  assert.equal(read(header,row.replace('12 | B | A','12 | A | B')).winner,'A');
});
test('rejects unordered, shifted, truncated or mismatched evidence',()=>{
  for(const [h,r] of [
    [header.replace('Winner | Runner-up','Runner-up | Winner'),row],
    [header,row.replace('2020','2021')],[header,row.replace('Example','Example Qualifier')],
    [header,row.replace('12 |','12 | unknown |')],[header,row.replace(' | B | A',' | A | A')],
    [header,row.replace(' | B | A',' | B')],[header,row.replace(' | A',' | another team')]
  ]) assert.throws(()=>read(h,r));
});
