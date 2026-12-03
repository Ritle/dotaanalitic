import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../..', import.meta.url));
const runDir = join(root, '.tools/bo3-readiness-rollout-20261202');
const baselinePath = join(runDir, 'dl30-bo3-readiness-first-20261202.json');
const cutoff = Date.parse('2026-12-03T13:40:00+03:00');
const origin = 'http://localhost:5173';
const local = 'http://127.0.0.1:3000';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const log = async event => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event });
  await appendFile(join(runDir, 'round2-watch.jsonl'), line + '\n');
  console.log(line);
};
async function request(path, options) {
  const response = await fetch(local + path, { ...options, signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw Error('local_http_' + response.status);
  return response;
}

async function observe() {
  if (Date.now() >= cutoff) return { status: 'window_closed' };
  const bytes = await readFile(baselinePath);
  assert.equal(sha(bytes), '93b21adb0dffb0dbdbb4b1c091ce27d592c09d06caf138c5368f7fc5173d2635');
  const baseline = JSON.parse(bytes);
  const round = baseline.rows.filter(row => row.scheduledAt.slice(0, 10) === '2026-12-03');
  assert.equal(round.length, 12);
  const { login, password } = JSON.parse((await readFile(join(root, '.tools/private-owner/access.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const session = await request('/api/v1/auth/login', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ login, password }) });
  const headers = { origin, cookie: session.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
    'content-type': 'application/json', 'x-csrf-token': (await session.json()).csrfToken };
  try {
    const old = await (await request('/api/v1/upcoming?page=1', { headers })).json();
    const fresh = old.expiresAt && Date.parse(old.expiresAt) > Date.now();
    if (Date.now() >= cutoff) return { status: 'window_closed' };
    const schedule = fresh ? old : await (await request('/api/v1/upcoming/refresh?page=1',
      { method: 'POST', headers, body: '{}' })).json();
    const tag = new Date().toISOString().replace(/[:.]/g, '-');
    const exported = join(runDir, 'round2-observations-' + tag + '.json');
    execFileSync(process.execPath, ['tools/research/export-bo3-readiness.mjs', '11243', exported],
      { cwd: root, stdio: 'pipe', timeout: 25_000 });
    const source = JSON.parse(await readFile(exported, 'utf8'));
    const rowsById = Map.groupBy(source.rows, row => row.providerMatchId);
    const evidence = round.map(initial => {
      const observed = rowsById.get(initial.providerMatchId) ?? [];
      assert.deepEqual(observed[0], initial);
      const beforeScheduled = observed.filter(row => row.scheduledAt && row.observedAt < row.scheduledAt);
      const first = predicate => beforeScheduled.find(row => row.opponents.length === 2 && predicate(row.opponents))?.observedAt ?? null;
      const latest = observed.at(-1);
      return { matchId: initial.providerMatchId, scheduledAt: latest.scheduledAt, latestAt: latest.observedAt,
        firstPairAt: first(() => true), firstConfirmedAt: first(sides => sides.every(side => side.lineupReady)),
        firstFullHistoryAt: first(sides => sides.every(side => side.playersWithHistory === 5)),
        firstFullConfirmedAccountHistoryAt: first(sides => sides.every(side => side.playersWithConfirmedAccountHistory === 5)),
        opponents: latest.opponents };
    });
    const summary = { format: 'dl30-round2-readiness-comparison-v2',
      status: fresh ? 'cache_fresh' : schedule.status, reason: schedule.reason,
      sourceFetchedAt: schedule.snapshot?.source.fetchedAt ?? null, observations: source.rows.length,
      paired: evidence.filter(row => row.firstPairAt).length,
      confirmed: evidence.filter(row => row.firstConfirmedAt).length,
      fullHistory: evidence.filter(row => row.firstFullHistoryAt).length,
      fullConfirmedAccountHistory: evidence.filter(row => row.firstFullConfirmedAccountHistoryAt).length };
    await writeFile(join(runDir, 'round2-readiness-' + tag + '.json'),
      JSON.stringify({ ...summary, evidence }, null, 2) + '\n', { flag: 'wx' });
    return { ...summary, tag };
  } finally {
    await request('/api/v1/auth/logout', { method: 'POST', headers, body: '{}' });
  }
}

try {
  const [command, ...extras] = process.argv.slice(2);
  assert(!extras.length && (!command || command === '--check-config'));
  if (command) console.log(JSON.stringify({ cutoff: new Date(cutoff).toISOString(), local, runDir }));
  else await log(await observe());
} catch (error) {
  const reason = /^local_http_\d{3}$/.test(error?.message ?? '') ? error.message : 'local_capture_failed';
  await log({ status: 'error', reason });
  process.exitCode = 1;
}
