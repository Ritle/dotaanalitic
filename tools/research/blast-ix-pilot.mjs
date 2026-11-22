import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, readFile} from 'node:fs/promises';
import {gzipSync, gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {canonicalContextJson, createDatabase, prepareReleaseHistory, sql, V1DataRepository} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {id, sha} from './exposure-ledger-core.mjs';
import {saveOnce} from './bo3-history-queue-details.mjs';
import {allowedMaps, earlierMaps} from './bo3-uniform-history.mjs';
import {rawRecordedBy} from './bo3-essence-history.mjs';

const directory = '.tools/blast-ix-pilot';
const scopeFile = 'docs/evidence/s3-09-blast-ix-pilot-scope.json';
const script = 'tools/research/blast-ix-pilot.mjs';
const recipe = 'docs/evidence/s3-09-bo3-direct-protocol-replay.json';
const ledger = 'docs/evidence/s3-09-series-exposure-review-r13.json';
const registrationFiles = ['docs/evidence/s3-09-wallachia-bo3-registration.json', 'docs/evidence/s3-09-four-edition-bo3-registration.json'];
const endpoint = 'https://api.pandascore.co/series/11187/matches/upcoming?per_page=100&page=1&sort=scheduled_at%2Cid';
const end = '2026-11-30T00:00:00.000Z';
const json = value => JSON.stringify(value, null, 2) + '\n';
const read = async path => JSON.parse(await readFile(path));
const us = at => (BigInt(Date.parse(at)) * 1000n).toString();
const instant = () => new Date().toISOString();
const primaryPath = key => directory + '/primary-' + id(key) + '.json';

async function store(path, bytes) {
  try { await saveOnce(path, bytes); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    assert.equal(sha(await readFile(path)), sha(bytes), 'conflicting immutable content');
  }
}

export function fixtures(rows, at, stages) {
  const seen = new Set();
  const matches = [];
  for (const r of rows) {
    const key = id(String(r.id)), stage = id(String(r.tournament_id));
    assert(!seen.has(key) && String(r.serie_id) === '11187' && String(r.league_id) === '5319' &&
      stages.includes(stage) && r.status === 'not_started', 'unexpected schedule record');
    seen.add(key);
    if (r.number_of_games !== 3 || !(Date.parse(r.scheduled_at) > Date.parse(at) && Date.parse(r.scheduled_at) < Date.parse(end))) continue;
    const teams = r.opponents.map(o => ({id:id(String(o.opponent.id)), name:o.opponent.name}));
    assert(teams.length <= 2 && new Set(teams.map(t => t.id)).size === teams.length);
    matches.push({matchId:key, stageId:stage, scheduledAt:new Date(r.scheduled_at).toISOString(), teams});
  }
  return matches;
}

async function schedule(stages) {
  assert(process.env.PANDASCORE_API_TOKEN, 'schedule token required');
  const response = await fetch(endpoint, {redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer ' + process.env.PANDASCORE_API_TOKEN}});
  if (!response.ok) throw Error('schedule HTTP ' + response.status);
  const raw = Buffer.from(await response.arrayBuffer()), fetchedAt = instant();
  const rows = JSON.parse(raw);
  assert(Array.isArray(rows) && response.headers.get('x-total') === String(rows.length) &&
    response.headers.get('x-page') === '1' && !/rel="?next/i.test(response.headers.get('link') ?? ''), 'incomplete schedule');
  const digest = sha(raw);
  await store(directory + '/schedule-' + digest + '.json', raw);
  return {url:endpoint, fetchedAt, sha256:digest, matches:fixtures(rows, fetchedAt, stages)};
}

async function init() {
  const audit = await read('docs/evidence/s3-09-blast-ix-input-readiness.json');
  const stages = audit.sources.scopedSchedule.stageIds;
  const observation = await schedule(stages);
  const hashes = {};
  for (const path of [script,recipe,ledger,...registrationFiles,'tools/research/bo3-uniform-history.mjs',
    'tools/research/bo3-essence-history.mjs','tools/research/bo3-uniform-history-policy.json']) hashes[path] = sha(await readFile(path));
  const registeredAt = instant();
  const matches = observation.matches.filter(m => Date.parse(m.scheduledAt) > Date.parse(registeredAt));
  assert(matches.length > 0);
  await saveOnce(scopeFile, json({format:'blast-ix-private-development-pilot-v1', registeredAt, end,
    candidate:'bo3-direct-player-mean-elo-v1', validationRegistered:false, publicProbabilities:false,
    editionId:'11187', nativeLeagueId:'20208', stageIds:stages, historyFrom:'2024-01-01T00:00:00.000Z',
    rule:'Fixed remaining scheduled BO3 IDs at registration, including TBD. Earliest timely saved ready calculation per series. Use latest pre-cutoff owner templates through reviewed provider bindings. Keep unavailable attempts. No outcomes or interim metrics.',
    hashes, schedule:{url:endpoint,fetchedAt:observation.fetchedAt,sha256:observation.sha256}, matches}));
  console.log('pilot scope saved', matches.length);
}

async function verifyScope(scope) {
  for (const [path,digest] of Object.entries(scope.hashes)) assert.equal(sha(await readFile(path)), digest, path);
  const verified = execFileSync(process.execPath,['tools/research/bo3-direct-protocol-replay.mjs','verify'],{encoding:'utf8',windowsHide:true});
  assert.equal(verified.trim(), 'verify ' + scope.hashes[recipe]);
  const raw = await readFile(directory + '/schedule-' + scope.schedule.sha256 + '.json');
  assert.equal(sha(raw),scope.schedule.sha256);
  assert.deepEqual(scope.matches,fixtures(JSON.parse(raw),scope.registeredAt,scope.stageIds));
}

async function templates(db, at) {
  const {rows} = await sql`WITH bindings AS (SELECT DISTINCT ON(provider_team_id) * FROM expected_roster_catalogue_bindings
    WHERE recorded_at<=${at}::timestamptz ORDER BY provider_team_id,revision DESC),
    fives AS (SELECT DISTINCT ON(team_id) * FROM owner_lineup_templates WHERE confirmed_at<=${at}::timestamptz ORDER BY team_id,revision DESC)
    SELECT b.provider_team_id::text AS provider,b.team_id::text AS team,b.id::text AS binding,b.recorded_at AS bound,
      f.id::text AS template,f.confirmed_at AS selected,f.revision,p.id::text AS player,p.opendota_account_id::text AS account
    FROM bindings b LEFT JOIN fives f ON f.team_id=b.team_id AND f.owner_user_id=b.owner_user_id
    LEFT JOIN LATERAL jsonb_array_elements(f.lineup) slot ON true LEFT JOIN players p ON p.id=(slot->>'playerId')::bigint
    ORDER BY b.provider_team_id,(slot->>'rolePos')::int`.execute(db);
  return Map.groupBy(rows,r => r.provider);
}

async function replayHistory(data, scope, at) {
  const {history, inventory} = prepareReleaseHistory(data);
  assert.equal(history.syntheticOnly,false);
  assert.equal(history.snapshotAtUs,us(at));
  const reserved = {editions:new Set([scope.nativeLeagueId]),maps:new Set(),series:new Set()};
  for (const path of registrationFiles) {
    const reg = await read(path);
    for (const league of reg.window.editionIds) reserved.editions.add(league);
    for (const r of reg.rows) {
      reserved.series.add('opendota:' + r.seriesId);
      for (const m of r.mapIds) reserved.maps.add(m);
    }
  }
  const candidates = new Map(inventory.source.candidates.map(c => [c.matchId,c]));
  const maps = earlierMaps(allowedMaps(history.maps,inventory.metadata,reserved),us(at))
    .filter(m => rawRecordedBy(m,candidates.get(m.matchId),BigInt(us(at))));
  const {sourceFingerprint: original, ...body} = {...history,maps};
  const sourceFingerprint = sha(canonicalContextJson(body));
  return {sourceFingerprint,build:createV1FeatureBuilder({...body,sourceFingerprint})};
}

async function features(db, scope, at) {
  const data = await new V1DataRepository(db).exportReleaseInventory({fromAt:scope.historyFrom,toAt:at,snapshotAt:at,maxMaps:5000},
    [{path:script,sha256:scope.hashes[script]}]);
  const context = await replayHistory(data,scope,at);
  const bytes = gzipSync(JSON.stringify(data));
  const inventorySha256 = sha(bytes);
  await store(directory + '/inventory-' + inventorySha256 + '.json.gz',bytes);
  return {inventorySha256,...context};
}

export function scenarioFor(match, groups, at) {
  const fives = match.teams.map(t => groups.get(t.id));
  if (fives.length !== 2) return {reason:'OPPONENTS_PENDING'};
  if (fives.some(g => !g)) return {reason:'TEAM_BINDING_MISSING'};
  if (fives.some(g => g.length !== 5 || g.some(p => !p.template || !p.player || !p.account))) return {reason:'OWNER_FIVE_INCOMPLETE'};
  if (fives[0][0].team === fives[1][0].team) return {reason:'CONFLICTING_TEAM_BINDINGS'};
  fives.sort((a,b) => BigInt(a[0].team) < BigInt(b[0].team) ? -1 : 1);
  if (['player','account'].some(k => new Set(fives.flat().map(p => p[k])).size !== 10)) return {reason:'NON_DISTINCT_LINEUPS'};
  const slots = g => g.map(p => ({playerId:p.player,accountId:p.account}));
  const selected = new Date(Math.max(...fives.flat().map(p => +p.selected))).toISOString();
  assert(Date.parse(selected) <= Date.parse(at));
  return {bindings:fives.map(([p]) => ({provider:p.provider,team:p.team,binding:p.binding,boundAt:p.bound,template:p.template,
    selectedAt:p.selected,revision:p.revision})), scenario:{schemaVersion:1,cutoffAtUs:us(at),targetMatchId:null,
    teamA:slots(fives[0]),teamB:slots(fives[1]),lineup:{basis:'expected',source:'owner_lineup_templates',
      selectedAtUs:us(selected),revision:fives.map(([p]) => p.template + '-r' + p.revision).join('/')}}};
}

async function primary(matchId, recover = false) {
  let bytes;
  try {
    bytes = await readFile(primaryPath(matchId));
  } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
  const saved = JSON.parse(bytes), sealPath = directory + '/seal-' + matchId + '.json';
  let seal;
  try { seal = await read(sealPath); }
  catch (e) {
    if (e.code !== 'ENOENT' || !recover) throw e;
    // Allocate this receipt only after reading the atomically published primary.
    try { await saveOnce(sealPath,json({sha256:sha(bytes),observedAt:instant()})); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    seal = await read(sealPath);
  }
  assert.equal(seal.sha256,sha(bytes));
  assert.equal(saved.matchId,matchId);
  assert(Date.parse(seal.observedAt)>=Date.parse(saved.cutoffAt));
  return {matchId,status:Date.parse(seal.observedAt)<Date.parse(saved.deadline)?'sealed':'late',
    sha256:seal.sha256,observedAt:seal.observedAt,deadline:saved.deadline};
}

async function capture(scope) {
  const observed = await schedule(scope.stageIds);
  const fresh = new Map(observed.matches.map(m => [m.matchId,m]));
  const excluded = new Set((await read(ledger)).seriesKeys);
  const rows = [], db = createDatabase(process.env.DATABASE_URL);
  try {
    const at = (await sql`SELECT clock_timestamp() AS t`.execute(db)).rows[0].t.toISOString();
    assert(Date.parse(at)>=Date.parse(observed.fetchedAt) && Date.parse(at)-Date.parse(observed.fetchedAt)<300000);
    const groups = await templates(db,at);
    let context;
    for (const target of scope.matches) {
      const key = target.matchId;
      const existing = await primary(key,true);
      if (existing) { rows.push(existing); continue; }
      const current = fresh.get(key);
      const deadline = current && current.scheduledAt < target.scheduledAt ? current.scheduledAt : target.scheduledAt;
      let reason = null;
      if (Date.now() >= Date.parse(deadline)) reason = 'PRESTART_WINDOW_CLOSED';
      else if (!current) reason = 'NOT_IN_FRESH_UPCOMING';
      else if (current.stageId !== target.stageId) reason = 'STAGE_CHANGED';
      else if (target.teams.some(t => !current.teams.some(c => c.id === t.id))) reason = 'OPPONENTS_CHANGED';
      else if (excluded.has(JSON.stringify(['pandascore',key]))) reason = 'PRIOR_SERIES_EXPOSURE';
      const input = reason ? {} : scenarioFor(current,groups,at);
      reason ??= input.reason;
      if (reason) { rows.push({matchId:key,status:'unavailable',reasons:[reason]}); continue; }
      context ??= await features(db,scope,at);
      const feature = context.build(input.scenario);
      if (feature.status !== 'ready') { rows.push({matchId:key,status:'unavailable',reasons:feature.reasons}); continue; }
      const probability = eloLink(feature.features.eloDifference);
      assert(Number.isFinite(probability) && probability > 0 && probability < 1);
      assert(Date.now()-Date.parse(observed.fetchedAt)<300000,'refresh expired schedule');
      if (Date.now()>=Date.parse(deadline)) {rows.push({matchId:key,status:'unavailable',reasons:['PRESTART_WINDOW_CLOSED']});continue;}
      const record = {format:'private-bo3-pilot-primary-v1',scopeSha256:sha(await readFile(scopeFile)),matchId:key,
        deadline,scheduleSha256:observed.sha256,scheduleAt:observed.fetchedAt,match:current,cutoffAt:at,
        inventorySha256:context.inventorySha256,sourceFingerprint:context.sourceFingerprint,...input,feature,probability};
      try { await saveOnce(primaryPath(key),json(record)); } catch(e) { if(e.code !== 'EEXIST') throw e; }
      rows.push(await primary(key,true));
    }
  } finally { await db.destroy(); }
  const checkedAt = instant(), report = {scopeSha256:sha(await readFile(scopeFile)),checkedAt,scheduleSha256:observed.sha256,rows};
  await saveOnce(directory + '/attempt-' + Date.parse(checkedAt) + '.json',json(report));
  console.log(json(report));
  return report;
}

async function run() {
  const mode = process.argv[2];
  await mkdir(directory,{recursive:true});
  if (mode === 'init') return init();
  assert(['capture','watch','verify'].includes(mode));
  const scope = await read(scopeFile);
  await verifyScope(scope);
  if (mode === 'verify') {
    const checks = [], histories = new Map();
    for (const m of scope.matches) {
      const receipt = await primary(m.matchId);
      if (!receipt) continue;
      const saved = await read(primaryPath(m.matchId));
      if (!histories.has(saved.inventorySha256)) {
        const inv = await readFile(directory + '/inventory-' + saved.inventorySha256 + '.json.gz');
        assert.equal(sha(inv),saved.inventorySha256);
        histories.set(saved.inventorySha256,await replayHistory(JSON.parse(gunzipSync(inv)),scope,saved.cutoffAt));
      }
      const history = histories.get(saved.inventorySha256);
      assert.equal(saved.sourceFingerprint,history.sourceFingerprint);
      assert.deepEqual(saved.feature,history.build(saved.scenario));
      const raw = await readFile(directory + '/schedule-' + saved.scheduleSha256 + '.json');
      assert.equal(sha(raw),saved.scheduleSha256);
      assert.deepEqual(saved.match,fixtures(JSON.parse(raw),saved.scheduleAt,scope.stageIds).find(r => r.matchId===m.matchId));
      assert.equal(saved.deadline,[m.scheduledAt,saved.match.scheduledAt].sort()[0]);
      assert(Date.parse(saved.scheduleAt) <= Date.parse(saved.cutoffAt));
      assert.equal(saved.scenario.cutoffAtUs,us(saved.cutoffAt));
      assert.equal(saved.scopeSha256,sha(await readFile(scopeFile)));
      assert.equal(saved.probability,eloLink(saved.feature.features.eloDifference));
      assert.equal(saved.feature.status,'ready');
      checks.push(receipt);
    }
    console.log('verified private pilot receipts',checks.length);
    return;
  }
  if (mode === 'capture') return capture(scope);
  while (Date.now() < Date.parse(scope.end)) {
    try {
      const report = await capture(scope);
      if (report.rows.every(r => r.status === 'sealed' || r.status === 'late' || r.reasons?.includes('PRESTART_WINDOW_CLOSED'))) return;
    } catch(e) { console.error(instant(), e.message); }
    await delay(30 * 60 * 1000);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run();
}
