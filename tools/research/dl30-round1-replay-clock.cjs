const assert = require('node:assert/strict');

const db = new URL(process.env.DATABASE_URL);
assert(['localhost', '127.0.0.1'].includes(db.hostname));
assert(['/dota_pc2_handoff_20261202', '/dota_pc1_dl30_integration_20261202'].includes(db.pathname));
assert.equal(process.env.API_HOST, '127.0.0.1');
assert.equal(process.env.API_PORT, '3188');

const NativeDate = Date;
const captured = NativeDate.parse('2026-12-02T10:19:23.551Z');
const started = process.hrtime.bigint();
const now = () => captured + Number((process.hrtime.bigint() - started) / 1000000n);

// The archived API uses both Date.now() and new Date(). Keep local timers advancing.
global.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [now()])); }
  static now() { return now(); }
};
