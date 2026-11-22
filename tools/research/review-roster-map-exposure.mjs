import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {id, sha} from './exposure-ledger-core.mjs';

const json = data => JSON.stringify(data, null, 2) + '\n';
const input = 'docs/evidence/s3-09-dl30-roster-source-exposure.json';
const oldPlanPath = 'tools/research/bo3-direct-esl-registration-plan-r7.json';
const newInventoryPath = 'docs/evidence/s3-09-series-exposure-review-r11.json';
const newPlanPath = 'tools/research/bo3-direct-esl-registration-plan-r8.json';
const bytes = await readFile(input);
const evidence = JSON.parse(bytes);
const priorRosterBytes = await readFile(evidence.prior.path);
assert.equal(sha(priorRosterBytes), evidence.prior.sha256);
const roster = JSON.parse(priorRosterBytes);
const fetched = roster.observedAt.tideboundAndResilience;
assert.equal(fetched.at, evidence.prior.fetchedAt);
const oldPlan = JSON.parse(await readFile(oldPlanPath));
const ref = oldPlan.exposure.inventory;
const priorBytes = await readFile(ref.path);
assert.equal(sha(priorBytes), ref.sha256);
const prior = JSON.parse(priorBytes);

const [meeting] = evidence.pandascore.rows;
assert.equal(evidence.pandascore.rows.length, 1);
assert.equal(meeting.edition, 'China Closed Qualifier season 9 2026');
assert.equal(meeting.status, 'finished');
assert.equal(meeting.bestOf, 3);
const teams = ['Team Resilience', 'Team Tidebound'];
assert.deepEqual(meeting.opponents.map(t => t.name).sort(), teams);
const localTeams = roster.teams.filter(t => teams.includes(t.team));
assert.equal(localTeams.length, 2);
const teamIds = localTeams.map(t => t.teamId).sort();
const maps = [...evidence.openDota].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
assert.deepEqual(maps.map(m => m.source.url).sort(), [...fetched.urls].sort());
assert.deepEqual(evidence.valve.nodes.flatMap(n => n.mapIds).sort(), maps.map(m => m.id).sort());
assert.equal(maps.length, meeting.games.length);
assert.equal(maps.length, 3);
assert.equal(new Set(maps.map(m => m.id)).size, 3);
const nodes = new Map(evidence.valve.nodes.map(n => [n.seriesId, n]));
assert.equal(nodes.size, 2);
for (const [index, m] of maps.entries()) {
  const game = meeting.games.find(g => g.position === index + 1);
  assert.equal(game.status, 'finished');
  assert.equal(game.duration, m.duration);
  assert.equal(maps.filter(other => other.duration === game.duration).length, 1);
  assert.equal(m.startedAt.slice(0, 10), game.beginAt.slice(0, 10));
  assert(localTeams.every(t => t.sample.some(s => s.id === m.id && s.leagueId === m.leagueId && s.start === m.startedAt)));
  assert.equal(m.source.url, 'https://api.opendota.com/api/matches/' + id(m.id));
  assert.equal(m.hasOutcome, true);
  const node = nodes.get(m.seriesId);
  assert(node.mapIds.includes(m.id));
  assert.equal(node.type, 1);
  assert.deepEqual([...node.teams].sort(), teamIds);
}
const mapIds = [...new Set([...prior.mapIds, ...maps.map(m => m.id)])].sort();
const key = (provider, value) => JSON.stringify([provider, id(value)]);
const nativeKeys = [...nodes.keys()].map(s => key('opendota', s));
const meetingKey = key('pandascore', meeting.id);
const seriesKeys = [...new Set([...prior.seriesKeys, ...nativeKeys, meetingKey])].sort();
const added = {maps: mapIds.length - prior.mapIds.length,
  openDotaSeries: nativeKeys.filter(s => !prior.seriesKeys.includes(s)).length,
  pandaScoreSeries: Number(!prior.seriesKeys.includes(meetingKey))};
const ledger = {...prior, capturedAt: evidence.capturedAt, sources: {[ref.path]: ref.sha256, [input]: sha(bytes)}, added,
  summary: {maps: mapIds.length, openDotaSeries: prior.summary.openDotaSeries + added.openDotaSeries,
    pandaScoreSeries: prior.summary.pandaScoreSeries + added.pandaScoreSeries}, mapIds, seriesKeys};
const plan = {...oldPlan, preparedAt: evidence.capturedAt, exposure: {inventory: {path: newInventoryPath, sha256: sha(json(ledger))}}};
const mode = process.argv[2] ?? 'verify';
assert(['capture', 'verify'].includes(mode));
for (const [path, data] of [[newInventoryPath, ledger], [newPlanPath, plan]]) {
  if (mode === 'capture') {
    try { await writeFile(path, json(data), {flag: 'wx'}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  assert.equal(sha(await readFile(path)), sha(json(data)), path);
}
console.log({added, total: ledger.summary});
