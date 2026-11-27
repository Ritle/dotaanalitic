import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../tools/research/', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const unit = name => read('dl30-systemd/dota-dl30-' + name);
const plan = JSON.parse(await read('bo3-live-timing-plan.json'));

test('the UTC poll calendar matches every slot of the registered observation window', async () => {
  const poll = await unit('poll.timer');
  const match = /^OnCalendar=(\d{4})-(\d{2})-(\d{2})\.\.(\d{2}) \*:(\d{2}(?:,\d{2})*):00 UTC$/m.exec(poll);
  assert(match, 'expected a single fixed-date UTC calendar');
  const [, year, month, first, last, minutes] = match;
  const timestamps = [];
  for (let day = Number(first); day <= Number(last); day++) {
    for (let hour = 0; hour < 24; hour++) {
      for (const minute of minutes.split(',')) {
        timestamps.push(Date.UTC(+year, +month - 1, day, hour, +minute));
      }
    }
  }
  const expected = [];
  for (let slot = Date.parse(plan.windowStart); slot < Date.parse(plan.windowEnd); slot += plan.intervalMinutes * 60_000) {
    expected.push(slot);
  }
  assert.deepEqual(timestamps, expected);
  assert.match(poll, /^Persistent=false$/m);
});

test('one final report is scheduled ten minutes after closing and can run after reboot', async () => {
  const timer = await unit('report.timer');
  const scheduled = new Date(Date.parse(plan.windowEnd) + 10 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  assert.deepEqual(timer.match(/^OnCalendar=.*$/gm), ['OnCalendar=' + scheduled + ' UTC']);
  assert.match(timer, /^Persistent=true$/m);
});

test('poll and report use the same durable archive and dedicated account', async () => {
  const [poll, report] = await Promise.all([unit('poll.service'), unit('report.service')]);
  for (const service of [poll, report]) {
    assert.match(service, /^User=dota-dl30$/m);
    assert.match(service, /^StateDirectory=dota-dl30$/m);
  }
  assert(poll.includes('bo3-live-timing.mjs poll /var/lib/dota-dl30/receipts'));
  assert(report.includes('bo3-live-timing.mjs report-final /var/lib/dota-dl30/receipts /var/lib/dota-dl30/final.json'));
});
