import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {member} from './bo5-development-baseline.mjs';
import {buildSeriesDevelopmentDataset} from './series-development-core.mjs';

const root = '.tools/bo5-inventory-20261128';
const archivePin = [root + '/s3-09-bo5-archive-20261128.json', '109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'];
const referencePin = ['.tools/bo5-expanded-history-23.json', 'c4383ddb0e0d16aa2be7c56e8d81ec705c81e6a3da0eec84e72728a35aa4a7d1'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function read([path, expected]) {
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), expected, path);
  return JSON.parse(bytes);
}
function id(value) {
  assert(typeof value === 'string' || Number.isSafeInteger(value));
  assert(/^[1-9]\d*$/.test(String(value)));
  return String(value);
}
const sameIds = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());

// Retain team membership and clocks, omitting winners and bracket advancement.
export function project(raw, leagueId) {
  assert.equal(id(raw.info.league_id), leagueId);
  const series = raw.series_infos.map(info => {
    const teams = [id(info.team_id_1), id(info.team_id_2)];
    assert(teams[0] !== teams[1] && Number.isSafeInteger(info.start_time) && info.start_time > 0);
    assert(info.match_ids.length > 0);
    return {id:id(info.series_id), teams, start:info.start_time, maps:info.match_ids.map(id), bracket:false};
  });
  const byId = new Map(series.map(row => [row.id, row]));
  assert.equal(byId.size, series.length);
  const maps = series.flatMap(row => row.maps);
  assert.equal(new Set(maps).size, maps.length, 'repeated Valve map');
  function visit(group) {
    for (const node of group.nodes.filter(item => item.matches.length)) {
      const row = byId.get(id(node.series_id));
      assert(row, 'played bracket node missing from series list');
      sameIds(row.maps, node.matches.map(map => id(map.match_id)));
      sameIds(row.teams, [id(node.team_id_1), id(node.team_id_2)]);
      row.bracket = node.is_completed === true && node.has_started === true;
    }
    group.node_groups.forEach(visit);
  }
  raw.node_groups.forEach(visit);
  return series;
}

function sources(archive, editions) {
  return [...new Set(editions.map(e => e.leagueId))].sort().map(leagueId => {
    const path = root + '/league-' + leagueId + '.json';
    const receipt = read([path, archive.inputs[path]]);
    const rawPath = receipt.source.path ?? (leagueId === '19101' ? '.tools/bo5-path-19101.json' : '.tools/h3-gqueue-brackets/' + leagueId + '.json');
    return {leagueId, url:receipt.source.url, rawSha256:receipt.rawSha256,
      series:project(read([rawPath, receipt.rawSha256]), leagueId)};
  });
}

// A series start does not establish an absent map's completion time.
export function classify(map, cutoff, used, excluded, assessment) {
  if (!map) return {status:'absent', reasons:['MISSING_FROM_INVENTORY']};
  const earlier = BigInt(map.startedAtUs) < cutoff && map.endedAtUs !== null && BigInt(map.endedAtUs) < cutoff;
  if (used.has(map.matchId)) {
    assert(earlier && !excluded.has(map.matchId) && !assessment.reasons.length, 'invalid Elo history');
    return {status:'used', reasons:[]};
  }
  const reasons = [...assessment.reasons];
  if (!earlier) reasons.push('COMPLETION_BEFORE_CUTOFF_UNVERIFIED');
  if (excluded.has(map.matchId)) reasons.push('RESERVED_BO5_MAP');
  assert(reasons.length, 'eligible earlier map missing from Elo');
  return {status:'omitted', reasons};
}

function run(archive, editions, leagues, sourceSha256) {
  const reference = read(referencePin), inventory = read(reference.expandedFile);
  const corpusPath = '.tools/s309-corpus-r2.json';
  const corpus = read([corpusPath, archive.inputs[corpusPath]]);
  const groups = new Map(corpus.plans.flatMap(plan => plan.groups).map(group => [group.providerSeriesId, group]));
  const audits = new Map(corpus.audit.rows.map(row => [row.providerSeriesId, row]));
  const targets = editions.map(e => member(e, audits.get(e.seriesId), groups.get(e.seriesId)));
  const excluded = new Set(targets.flatMap(t => t.mapIds));
  const dataset = buildSeriesDevelopmentDataset(inventory, {format:'series-membership-audit-v1', rows:targets}, corpus, excluded);
  assert.equal(dataset.fingerprint, reference.full.datasetFingerprint, 'different Elo input');
  const assessments = new Map(prepareReleaseHistory(inventory).assessments.map(row => [row.matchId, row]));
  const maps = new Map(inventory.source.candidates.map(m => [m.matchId, m]));
  const metadata = new Map(inventory.metadata.map(m => [m.matchId, m]));
  const meetings = dataset.rows.map(({input, result, status}) => {
    const edition = editions.find(e => e.earliestObservedMap === input.firstMapId);
    const {leagueId, seriesId} = edition, cutoff = BigInt(input.cutoffAtUs);
    const source = leagues.find(l => l.leagueId === leagueId);
    const target = source.series.find(s => s.id === seriesId);
    const used = new Set(result.history.usedMatchIds);
    const first = metadata.get(input.firstMapId);
    sameIds(target.maps, edition.mapIds);
    sameIds(target.teams, [first.radiantProviderTeamId, first.direProviderTeamId]);
    assert.equal(BigInt(target.start) * 1000000n, cutoff);
    const prior = source.series.filter(s => s.start < target.start && s.teams.some(t => target.teams.includes(t)));
    const rows = prior.flatMap(s => s.maps.map(matchId => {
      const m = maps.get(matchId), meta = metadata.get(matchId);
      if (m) {
        assert.equal(meta.leagueId, leagueId);
        sameIds(s.teams, [meta.radiantProviderTeamId, meta.direProviderTeamId]);
      }
      return {matchId, seriesId:s.id, participantIds:s.teams.filter(t => target.teams.includes(t)),
        bracketConfirmed:s.bracket, ...classify(m, cutoff, used, excluded, assessments.get(matchId))};
    }));
    const listed = new Set(rows.map(row => row.matchId));
    // Reconcile in the reverse direction too. A local-only earlier map is evidence of a schedule gap.
    for (const meta of inventory.metadata) {
      if (meta.leagueId !== leagueId || listed.has(meta.matchId)) continue;
      const m = maps.get(meta.matchId);
      const participantIds = [meta.radiantProviderTeamId, meta.direProviderTeamId].filter(t => target.teams.includes(t));
      if (participantIds.length && BigInt(m.startedAtUs) < cutoff) {
        rows.push({matchId:m.matchId, seriesId:null, participantIds, bracketConfirmed:false,
          ...classify(m, cutoff, used, excluded, assessments.get(m.matchId))});
      }
    }
    function counts(items) {
      const n = status => items.filter(row => row.status === status).length;
      return {observed:items.length, used:n('used'), omitted:n('omitted'), absent:n('absent'),
        localOnly:items.filter(row => row.seriesId === null).length};
    }
    return {seriesId, leagueId, edition:edition.name, forecastStatus:status, cutoffAtUs:input.cutoffAtUs,
      listedEarlierSeries:prior.length, bracketConfirmedEarlierSeries:prior.filter(s => s.bracket).length,
      ...counts(rows), teams:target.teams.map(teamId => ({teamId,...counts(rows.filter(r => r.participantIds.includes(teamId)))})), maps:rows};
  });
  return {format:'bo5-tournament-path-v1', purpose:'development_only', referencePin, sourceSha256,
    datasetFingerprint:dataset.fingerprint, scope:'organizations_within_valve_league', historyAvailability:reference.historyAvailability,
    completeness:'relative_to_archived_series_list_and_local_inventory', meetings};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, hash, output, ...extra] = process.argv.slice(2);
  const archive = read(archivePin), editions = archive.local.filter(e => e.fullSeries && e.firstMapFiveEach);
  assert(file && !extra.length);
  let result, destination;
  if (mode === 'sources') {
    assert(!hash && !output);
    result = sources(archive, editions);
    destination = file;
  } else {
    assert(mode === 'review' && output);
    result = run(archive, editions, read([file, hash]), hash);
    destination = output;
  }
  const bytes = JSON.stringify(result) + '\n';
  writeFileSync(destination, bytes, {flag:'wx'});
  console.log(JSON.stringify({sha256:digest(bytes), bytes:Buffer.byteLength(bytes)}));
}
