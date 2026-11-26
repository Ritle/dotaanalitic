import test from 'node:test';
import assert from 'node:assert/strict';
import {projectAnnualSearchResult,projectTierCalendar} from '../../tools/research/project-tier-calendar.mjs';

const header = '# | Tier | Tournament | Organizer | Date | Prize | Venue | Count | Winner | Runner-up';
const first = '1 | Tier 1 | | Invitational | Host | Sep 06–10, 2021 | amount | venue | 8 | hidden first | hidden second';
const second = '2 | Tier 2 | | Other | Host | Jan 01–09, 2021 | amount | venue | 8 | hidden | hidden';

test('annual table projection drops placements and unrelated text', () => {
  assert.deepEqual(projectTierCalendar(['preface',header,first,second,'unrelated results'].join('\n'),2021),
    [{rank:1,tournament:'Invitational',dates:'Sep 06–10, 2021'}]);
});

test('preserves explicitly cancelled tournaments in the denominator of the calendar only', () => {
  const cancelled = first.replace('hidden first | hidden second','Cancelled');
  assert.deepEqual(projectTierCalendar([header,cancelled,second].join('\n'),2021),
    [{rank:1,tournament:'Invitational',dates:'Sep 06–10, 2021',cancelled:true}]);
  assert.throws(() => projectTierCalendar([header,cancelled.replace('Cancelled','unknown'),second].join('\n'),2021),
    /Unrecognized calendar table/);
});

test('incomplete or shifted search fragments fail without reproducing source rows', () => {
  for (const lines of [[header,first],[header,first.replace('| |','|'),second],[header,first,second.replace('2 |','3 |')]]) {
    assert.throws(()=>projectTierCalendar(lines.join('\n'),2021), e=> e instanceof Error && !e.message.includes('hidden'));
  }
});

test('search projection cannot fill a truncated result from a different source or year', () => {
  const target = 'Annual (https://liquipedia.net/dota2/Portal%3AStatistics/2021)';
  const other = 'Other (https://liquipedia.net/dota2/Portal:Statistics/2020)';
  const section = [target,header,first,second].join('\n');
  assert.equal(projectAnnualSearchResult([other,'hidden','-----',section].join('\n'),2021)[0].tournament,'Invitational');
  assert.throws(() => projectAnnualSearchResult([target,header,first,'-----',other,second].join('\n'),2021),/Incomplete/);
});
