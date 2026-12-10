import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {id, sha} from './exposure-ledger-core.mjs';
import {privateSwissInventory} from './register-dl30-swiss.mjs';
import {readPcInventories} from './reconcile-dl30-pc-inventories.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const project = fn => Object.fromEntries(fields.map(k => [k,fn(k)]));
const counts = inventory => project(k => inventory[k].length);
const merge = (...inputs) => project(k => [...new Set(inputs.flatMap(v => v[k]))].sort());
const sets = inventory => project(k => new Set(inventory[k]));
const json = value => JSON.stringify(value,null,2)+'\n';
const native = value => id(Number.isSafeInteger(value) ? String(value) : value);

async function pinned(path,digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),digest,'changed input: '+path);
  return bytes;
}

export function evidenceIds(kind,data) {
  const ids = project(() => new Set());
  const map = v => ids.mapIds.add(native(v));
  const series = v => ids.openDotaSeriesIds.add(native(v));
  const meeting = v => ids.pandaScoreMeetingIds.add(native(v));
  function windowAt(value) {
    const time = Date.parse(value);
    assert(time >= Date.parse('2026-12-05T21:00:00Z') && time < Date.parse('2026-12-10T21:00:00Z'),'outside Moscow review dates');
  }
  function protocol(row) {
    assert.equal(String(row.tourney.league_id),'19944');
    assert([2,3].includes(row.match_outcome) && row.duration > 0);
    map(row.match_id);
  }
  assert(data.syntheticOnly !== true && data.source?.syntheticOnly !== true);
  switch (kind) {
    case 'valveBracket': {
      windowAt(data.source.fetchedAt);
      assert.equal(sha(data.body),data.source.payloadSha256);
      const graph = JSON.parse(data.body);
      assert.equal(String(graph.info.league_id),'20635');
      function scan(group) {
        for (const n of group.nodes) {
          if (n.is_completed !== true) continue;
          for (const game of n.matches) {
            if (game.duration > 0 && game.winning_team_id > 0 &&
                [n.team_id_1,n.team_id_2].includes(game.winning_team_id)) map(game.match_id);
          }
        }
        group.node_groups.forEach(scan);
      }
      graph.node_groups.forEach(scan);
      break;
    }
    case 'eplHistory':
    case 'playoffHistory': {
      if (kind === 'eplHistory') {
        assert(['epl-bo3-history-candidate-v1','epl-bo3-history-candidate-v2'].includes(data.format));
        assert.equal(data.usage,'future-window-preparation');
        windowAt(data.evidenceCutoff);
      } else assert.equal(data.format,'dl30-bo3-preparation-history-v1');
      for (const row of (kind === 'eplHistory' ? data : data.history).maps) {
        assert(row.isPro === true && typeof row.teamAWon === 'boolean' && row.outcomeReceiptId);
        assert.match(row.payloadSha256,/^[a-f0-9]{64}$/);
        assert.match(row.seriesKey,/^opendota:[1-9]\d*$/);
        map(row.matchId);
        series(row.seriesKey.slice(9));
      }
      break;
    }
    case 'monitorClocks':
    case 'eplDurations': {
      windowAt(data.source.fetchedAt);
      assert.equal(data.source.provider,'opendota');
      if (kind === 'monitorClocks') assert.equal(data.format,'bo3-opening-clocks-v1');
      for (const row of data.rows) {
        assert.equal(String(row.league),'19944');
        if (!(row.duration > 0)) continue;
        map(row.match);
        if (row.series && row.series !== '0') series(row.series);
      }
      break;
    }
    case 'playoffStage':
    case 'eplStageA':
    case 'eplStageB':
      windowAt(data.source.fetchedAt);
      assert.equal(data.source.provider,'pandascore');
      for (const row of data.rows) {
        assert.equal(String(row.edition),kind === 'playoffStage' ? '11241' : '11267');
        if (row.games.some(game => Date.parse(game.end) > Date.parse(game.begin) &&
            Date.parse(game.end) <= Date.parse(data.source.fetchedAt))) meeting(row.id);
      }
      break;
    case 'lineupReview':
    case 'lineupSlots':
      for (const row of data.maps) {
        assert(row.rows.length && row.sources.length);
        row.sources.forEach(s => windowAt(s.fetchedAt));
        map(row.id);
        meeting(row.fixture);
      }
      break;
    case 'maplist':
      windowAt(data.sources[1].fetchedAt);
      assert.equal(data.sources[1].provider,'opendota');
      for (const row of data.matches.flat()) {
        assert.equal(row.league,'19944');
        assert(row.duration > 0);
        map(row.id);
        series(row.series);
      }
      break;
    case 'openDotaMap': {
      windowAt(data.source.fetchedAt);
      const body = data.rawBody ?? data.body;
      assert.equal(sha(body),data.source.payloadSha256);
      const row = JSON.parse(body);
      assert.equal(data.source.provider,'opendota');
      assert.equal(String(row.leagueid),'19944');
      assert.equal(typeof row.radiant_win,'boolean');
      map(row.match_id);
      series(row.series_id);
      break;
    }
    case 'valveBundle':
      for (const capture of data) {
        windowAt(capture.source.fetchedAt);
        const body = Buffer.from(capture.body,'base64');
        assert.equal(sha(body),capture.source.payloadSha256);
        protocol(JSON.parse(body));
      }
      break;
    case 'valveMap':
      protocol(data);
      break;
    case 'eplGraph':
      assert.equal(String(data.info.league_id),'19944');
      assert.equal(data.node_groups.length,0);
      break;
    case 'forecast':
      assert.equal(data.format,'private-dl30-playoff-bo3-v1');
      windowAt(new Date(Number(BigInt(data.cutoffAtUs)/1000n)).toISOString());
      break;
    case 'schedule':
      windowAt(data.fetchedAt);
      assert(data.rows.every(row => row.scheduledAt && row.stage));
      break;
    case 'eplMonitor':
      windowAt(data.observedAt);
      assert(data.receipts.every(row => ['unverified','awaiting_result'].includes(row.resultStatus)));
      break;
    default: throw Error('unreviewed archive type: '+kind);
  }
  return project(k => [...ids[k]].sort());
}

async function main([privatePath,reportPath,unionPath,...extra]) {
  const connectionString = process.env.RESEARCH_DATABASE_URL;
  assert(privatePath && reportPath && !extra.length && connectionString,'expected private output, report output, optional union output and read access to registry');
  const previous = JSON.parse(await pinned('.tools/pc2-dl31-pc-exclusions-20261211-r2.json','101514c9522c4f75d7d8ef809b649aa6972949bdd516ef1414942cc7a4eed55d'));
  const r3 = privateSwissInventory((await pinned('.tools/pc2-dl31-private-exclusions-20261211-r3.json',previous.privateSha)).toString(),previous.privateSha);
  const archives = await readFile('docs/evidence/pc2-december-exposure-sources-20261211.json');
  const contributions = {}, inputs = {};
  for (const [kind,files] of Object.entries(JSON.parse(archives))) {
    const inventories = [];
    for (const [file,digest] of Object.entries(files)) {
      const bytes = await pinned('.tools/'+file,digest);
      const body = file.endsWith('.gz') ? gunzipSync(bytes,{maxOutputLength:32*1024*1024}) : bytes;
      inventories.push(evidenceIds(kind,JSON.parse(body)));
    }
    const combined = merge(...inventories);
    contributions[kind] = {files:inventories.length,...counts(combined)};
    inputs[kind] = combined;
  }
  const expanded = merge(r3,...Object.values(inputs));
  const bytes = Buffer.from(json({format:'dl30-private-exposure-v1',mapIds:expanded.mapIds,seriesKeys:[
    ...expanded.openDotaSeriesIds.map(v => JSON.stringify(['opendota',v])),
    ...expanded.pandaScoreMeetingIds.map(v => JSON.stringify(['pandascore',v]))].sort()}));
  const privateSha = sha(bytes);
  const r4 = privateSwissInventory(bytes.toString(),privateSha);
  const read = inventory => readPcInventories('../../.tools/pc2-h2-cross-pc-exclusions-20261205/s304-dl30-local-series-review-2026-11-22T22-31-14-197Z.json',
    previous.pins.pc1,'.tools/pc2-h2-local-exposure-20261211.json',previous.pins.pc2,{connectionString,privateInventory:inventory,publish:false});
  const old = await read(r3), current = await read(r4);
  assert.equal(old.report.unionSha256,previous.registrationUnionSha256,'registry or previous scope changed; rebase required');
  assert.deepEqual(old.report.sharedRegistry.revisions,current.report.sharedRegistry.revisions);
  assert.deepEqual(current.inventory,merge(old.inventory,...Object.values(inputs)));
  const before = sets(old.inventory), after = sets(current.inventory);
  const swiss = JSON.parse(await pinned('.tools/pc2-h2-dl30-swiss-crosswalk-20261210.json',previous.pins.swissCrosswalk));
  assert.deepEqual(inputs.valveBracket.mapIds,swiss.ledger.flatMap(row => row.maps.map(m => m.mapId)).sort(),
    'completed bracket maps differ from the frozen Swiss map list');
  function remaining(inventory) {
    const clean = swiss.ledger.filter(row => {
      const result = screenExposure({seriesId:row.openDotaSeriesId,mapIds:row.maps.map(m => m.mapId),meetingId:row.pandaScoreMeetingId},inventory);
      assert.notEqual(result.status,'unresolved_pandascore_binding');
      return result.status === 'no_known_overlap';
    });
    return {maps:clean.reduce((total,row) => total+row.maps.length,0),series:clean.length};
  }
  const priorSwiss = remaining(before);
  assert.equal(priorSwiss.maps,previous.dl30SwissRetrospective.remainingMaps);
  assert.equal(priorSwiss.series,previous.dl30SwissRetrospective.remainingSeries);
  const report = {format:'pc2-december-private-exposure-review-v1',sourcesSha256:sha(archives),contributions,
    previousUnionSha256:old.report.unionSha256,registrationUnionSha256:current.report.unionSha256,
    registrationUnion:counts(current.inventory),added:project(k => current.inventory[k].filter(v => !before[k].has(v))),
    privateSha,swiss:{total:swiss.complete,minimum:swiss.minimumMapsAt80Percent,before:priorSwiss,after:remaining(after)},
    prospectiveStudiesModified:false,registryWrite:false,completeGlobalInventory:false};
  await publishArchiveBytes(privatePath,bytes);
  const reportBytes = Buffer.from(json(report));
  await publishArchiveBytes(reportPath,reportBytes);
  if (unionPath) {
    const unionBytes = Buffer.from(JSON.stringify(current.inventory));
    assert.equal(sha(unionBytes),report.registrationUnionSha256);
    await publishArchiveBytes(unionPath,unionBytes);
  }
  console.log(json({reportSha:sha(reportBytes),privateSha,added:counts(report.added),total:report.registrationUnion,swiss:report.swiss,contributions}));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv.slice(2));
