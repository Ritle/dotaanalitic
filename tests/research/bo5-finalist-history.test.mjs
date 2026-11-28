import assert from 'node:assert/strict';
import test from 'node:test';
import {historyQuery, summarizeHistory} from '../../tools/research/bo5-finalist-history.mjs';

const accounts = Array.from({length:10}, (_,i) => String(10+i));
const bindings = Object.fromEntries(accounts.map(a => [a,'player-'+a]));
const target = {start:100, accounts, series:'90', league:'80', maps:['1000']};
const excluded = ['80','81'];
const rows = accounts.slice(0,5).map((id,i) => ({
  id, series:'20', league:'30', start_time:10+i, duration:20,
  slots:accounts.map((a,j) => [j<5 ? j : 128+j-5,a])
}));
const summarize = (maps,ids=bindings) => summarizeHistory(target,maps,ids,excluded);

test('requires five complete maps and ten distinct canonical identities per map', () => {
  assert.equal(summarize(rows).historyReady,true);
  assert.equal(summarize(rows.slice(1)).historyReady,false);
  assert.equal(summarize([]).minimumMaps,0);
  const missing = {...bindings};
  delete missing[accounts[9]];
  const incomplete = summarize(rows,missing);
  assert.equal(incomplete.verifiedTargets,9);
  assert.equal(incomplete.minimumMaps,5);
  assert.equal(incomplete.minimumVerifiedMaps,0);
  assert.equal(summarize(rows,{...bindings,'10':bindings['11']}).historyReady,false);
  assert.equal(summarize([{...rows[0],slots:rows[0].slots.slice(1)}]).minimumMaps,0);
});

test('rejects repeated maps, non-prior maps and target events', () => {
  assert.throws(() => summarize([...rows,rows[0]]));
  for (const edit of [{start_time:80},{duration:0},{league:'81'},{id:'1000'},{series:'90'}])
    assert.throws(() => summarize([{...rows[0],...edit}]));
});

test('checks completion of the prior series and excludes every reserved edition', () => {
  const query = historyQuery(target,excluded);
  assert.match(query,/m.leagueid NOT IN \(80,81\)/);
  assert.match(query,/GROUP BY series_id HAVING bool_and/);
  assert.match(query,/start_time\+duration<100/);
  assert.match(query,/l.tier IN \('professional','premium'\)/);
  assert.throws(() => historyQuery({...target,accounts:accounts.map(()=>'10')},excluded));
});
