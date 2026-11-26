import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {review} from './review-bo3-2021-calendar.mjs';
import {applyPlacementEvidence} from './review-bo3-2020-calendar.mjs';

const [historicalInput,calendarReview,output,...extra] = process.argv.slice(2);
assert(historicalInput && calendarReview && output && !extra.length);
async function pinned(path,expected) {
  const bytes = await readFile(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expected,'Input digest mismatch');
  return JSON.parse(bytes);
}
const historySha256 = '2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9';
const disclosureSha256 = '3d63a44a699b8789dedf082a2dc18ecdeaa7d68b5e6b56aaf40de53c48a98e40';
const history = await pinned(historicalInput,historySha256);
const source = await pinned(calendarReview,disclosureSha256);
const edition = review(history).editions.find(e=>e.leagueId === '12964');
const hold = source.otherPlacementHolds.find(h=>h.year===2021 && h.tournament===edition.name);
assert.deepEqual(hold.finalists,['PSG.LGD','Evil Geniuses']);
// PandaScore uses LGD Gaming for the other participant in this unique, independently
// bound BO5. Constrain the label translation to the two IDs of this edition's final.
const fixtures = history.editions.find(e=>e.leagueId===edition.leagueId).meetings.rows;
const finals = fixtures.filter(f=>f.status==='finished' && f.format===5);
assert.equal(finals.length,1);
assert.deepEqual(finals[0].opponents.toSorted((a,b)=>a.id-b.id),
  [{id:1653,name:'Evil Geniuses'},{id:1657,name:'LGD Gaming'}]);
applyPlacementEvidence(history,edition,6098,['LGD Gaming','Evil Geniuses']);
const matches = edition.matches.filter(m=>m.disclosure);
const newlyExcluded = matches.filter(m=>!m.direct && !m.registered).length;
const result = {format:'bo3-animajor-calendar-disclosures-v1',historySha256,disclosureSha256,
  edition:edition.edition,leagueId:edition.leagueId,matches,newlyExcluded,independentSeriesAdmitted:0};
await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log({forced:matches.length,newlyExcluded});
