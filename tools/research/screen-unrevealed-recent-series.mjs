import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {id, sha} from './exposure-ledger-core.mjs';
import {requestSource} from './clock-source-http.mjs';
import {h2R4Sha256, loadScreenSources} from './h2-screen-sources.mjs';

const originalWindow = {fromInclusive:'2026-12-09T00:00:00.000Z',untilExclusive:'2026-12-11T00:00:00.000Z'};
function windowSeconds(window) {
  const parse = value=>{
    assert(typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(value)
      && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value,'expected UTC whole seconds');
    return Date.parse(value)/1000;
  };
  const from = parse(window.fromInclusive), until = parse(window.untilExclusive);
  assert(from<until,'empty screening window');
  return {from,until};
}
const limit = 1000;
// DL30 has its own registered cohorts. Keep its playoff map metadata out of this capture.
export function buildRecentSeriesQuery(window) {
  const {from,until} = windowSeconds(window);
  return `WITH recent AS (
  SELECT m.match_id,m.leagueid,m.series_id FROM matches m JOIN leagues l USING (leagueid)
  WHERE m.start_time >= ${from} AND m.start_time < ${until} AND l.tier IN ('premium','professional')
    AND m.leagueid <> 20635
), siblings AS (
  SELECT DISTINCT leagueid,series_id FROM recent WHERE series_id > 0
)
SELECT m.match_id::text AS map, m.leagueid::text AS league, l.name, l.tier,
       m.series_id::text AS series, m.series_type, m.start_time
FROM matches m JOIN leagues l USING (leagueid)
WHERE m.start_time < ${until} AND (
  EXISTS (SELECT 1 FROM siblings s WHERE s.leagueid=m.leagueid AND s.series_id=m.series_id)
  OR EXISTS (SELECT 1 FROM recent r WHERE r.match_id=m.match_id AND coalesce(r.series_id,0)=0)
)
ORDER BY m.leagueid,m.series_id,m.start_time,m.match_id LIMIT ${limit}`;
}
export const recentSeriesQuery = buildRecentSeriesQuery(originalWindow);

function readPage(capture,window) {
  const {until} = windowSeconds(window);
  assert.equal(capture.query,buildRecentSeriesQuery(window),'unexpected metadata query');
  assert.equal(sha(capture.body),capture.sha256,'metadata checksum mismatch');
  assert(Date.parse(capture.fetchedAt)>=until*1000,'metadata retrieved before cutoff');
  const {rows,rowCount,err} = JSON.parse(capture.body);
  assert(err===null && Array.isArray(rows) && rows.length===rowCount && rows.length<limit,'incomplete metadata response');
  const seen = new Set();
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(),['league','map','name','series','series_type','start_time','tier']);
    id(row.map);
    id(row.league);
    assert(row.league!=='20635' && !seen.has(row.map),'protected league or duplicate map');
    assert(typeof row.name==='string' && ['premium','professional'].includes(row.tier),'invalid league metadata');
    assert(Number.isSafeInteger(row.start_time) && row.start_time>0 && row.start_time<until,'invalid map time');
    assert(row.series_type===null || Number.isSafeInteger(row.series_type),'invalid provider series type');
    if (row.series!==null && row.series!=='0') id(row.series);
    seen.add(row.map);
  }
  return rows;
}

export function screenRecentSeries(capture, inventories,{checkUnlinked=false}={}) {
  const window = capture.window===undefined ? originalWindow : capture.window;
  const {from,until} = windowSeconds(window);
  const rows = readPage(capture,window);
  assert(inventories.length,'missing exposure inventories');
  const sources = inventories.map(({name,inventory,seriesLeagueId})=>({name,seriesLeagueId,
    mapIds:new Set(inventory.mapIds.map(id)),seriesIds:new Set(inventory.openDotaSeriesIds.map(id))}));
  const groups = new Map(), unlinked = [];
  for (const row of rows) {
    if (row.series===null || row.series==='0') {
      assert(row.start_time>=from,'unlinked map outside window');
      const entry={leagueId:row.league,mapId:row.map,startedAt:new Date(row.start_time*1000).toISOString(),
        decision:'awaiting_series_id'};
      if (checkUnlinked) {
        entry.hits=sources.filter(source=>source.mapIds.has(row.map)).map(source=>source.name);
        if (entry.hits.length) entry.decision='excluded_known_map';
      }
      unlinked.push(entry);
      continue;
    }
    const key = row.league+'/'+row.series;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const nativeIdCounts = new Map();
  for (const [opening] of groups.values()) {
    nativeIdCounts.set(opening.series,(nativeIdCounts.get(opening.series)??0)+1);
  }
  const series = [...groups.values()].map(group=>{
    const opening = group[0];
    assert(group.some(row=>row.start_time>=from),'series has no in-window map');
    const mapIds = group.map(row=>row.map);
    const hits = sources.flatMap(source=>{
      const maps = mapIds.filter(map=>source.mapIds.has(map));
      const nativeSeries = source.seriesIds.has(opening.series) &&
        (source.seriesLeagueId===undefined || source.seriesLeagueId===opening.league);
      return maps.length || nativeSeries ? [{source:source.name,mapIds:maps,nativeSeries}] : [];
    });
    const format = group.every(row=>row.series_type===opening.series_type) ?
      ({0:1,1:3,2:5,3:2}[opening.series_type]??null) : null;
    let decision = 'awaiting_evidence';
    const pending = [];
    if (hits.length) decision = 'excluded_whole_series';
    else if (opening.start_time<from) decision = 'started_before_window';
    else {
      if (format===null) pending.push('series_format_unverified');
      if (format!==3) pending.push('outside_bo3_format');
      if (nativeIdCounts.get(opening.series)>1) pending.push('native_id_shared_across_leagues');
      if (format!==null && mapIds.length<Math.ceil(format/2)) pending.push('observed_map_count_below_format_minimum');
      pending.push('official_tier_unverified','pandascore_binding_missing','two_pc_exposure_review_missing');
    }
    return {leagueId:opening.league,leagueName:opening.name,providerTier:opening.tier,seriesId:opening.series,
      firstObservedStartAt:new Date(opening.start_time*1000).toISOString(),bestOf:format,mapIds,hits,decision,pending};
  });
  return {format:'unrevealed-recent-series-screen-v1',window:{fromInclusive:new Date(from*1000).toISOString(),
    untilExclusive:new Date(until*1000).toISOString()},protectedLeagueIds:['20635'],fetchedAt:capture.fetchedAt,
    observedMaps:rows.length,series,unlinked,eligibleSeries:0,registered:false};
}

const blastFinalFile = new URL('../../docs/evidence/h2-history-exposure-blast-ix-final-20261211.json',import.meta.url);
const blastFinalSha256 = '9a987818bc76f336f0e38f807be3a75d4e1de42e7255794e16dbac1e1c406fbc';

function replayScreen(metadata,registryBytes,supplements,version=1) {
  const capture=JSON.parse(metadata), registry=JSON.parse(registryBytes);
  assert(Array.isArray(registry.revisions) && registry.revisions.length,'missing shared registry revisions');
  assert(Date.parse(registry.observedAt)>=Date.parse(capture.fetchedAt),'registry snapshot predates metadata');
  const inventories=[{name:'shared_registry',inventory:registry.inventory}];
  for (const [index,bytes] of supplements.entries()) {
    const data=JSON.parse(bytes);
    const digest=sha(bytes);
    let name='supplement_'+(index+1);
    if (version>=2 && digest===h2R4Sha256) name='r4';
    if (version>=3 && digest===blastFinalSha256) name='blast_ix_final';
    // The Valve bracket binds this supplement's native series to BLAST league 20208.
    const seriesLeagueId=name==='blast_ix_final'?'20208':undefined;
    inventories.push({name,inventory:data.inventory??data,seriesLeagueId});
  }
  return {...screenRecentSeries(capture,inventories,{checkUnlinked:version>=2}),sourceSha256:sha(metadata),
    registry:{observedAt:registry.observedAt,revisions:registry.revisions.length,sha256:sha(registryBytes)},
    supplementSha256:supplements.map(sha)};
}

async function screenWithRequiredSources(metadata,inputs,version,load,readSupplement) {
  let [registry,...supplements]=inputs;
  const format='unrevealed-recent-series-screen-v'+version;
  const incomplete=reason=>({format,status:'incomplete',reason,
    message:'Проверка неполная',sourceSha256:sha(metadata),expectedR4Sha256:h2R4Sha256,registered:false});
  if (inputs.includes(null)) return incomplete('input_file_unavailable');
  let blastFinal;
  if (version===3) {
    try { blastFinal=await readSupplement(blastFinalFile); }
    catch { return incomplete('blast_ix_final_unavailable'); }
    if (sha(blastFinal)!==blastFinalSha256) return incomplete('blast_ix_final_digest_mismatch');
    supplements=supplements.filter(bytes=>sha(bytes)!==blastFinalSha256);
  }
  if (!supplements.some(bytes=>sha(bytes)===h2R4Sha256)) {
    if (version===2) return incomplete('r4_unavailable');
    const live=await load(!registry);
    if (live.reason) return incomplete(live.reason);
    if (!live.r4) return incomplete('r4_unavailable');
    if (sha(live.r4)!==h2R4Sha256) return incomplete('r4_digest_mismatch');
    registry??=live.registry;
    supplements.push(live.r4);
  }
  if (!registry) return incomplete('registry_unavailable');
  const snapshot=JSON.parse(registry);
  if (!Array.isArray(snapshot?.revisions) || !snapshot.revisions.length ||
    !snapshot.revisions.every(digest=>typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest)) ||
    !['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'].every(key=>Array.isArray(snapshot.inventory?.[key])) ||
    !(Date.parse(snapshot.observedAt)>=Date.parse(JSON.parse(metadata).fetchedAt))) {
    return incomplete('registry_snapshot_incomplete_or_stale');
  }
  if (blastFinal) supplements.push(blastFinal);
  return {...replayScreen(metadata,registry,supplements,version),format,
    status:'exclusions_checked',r4Sha256:h2R4Sha256};
}

export function currentScreen(metadata,inputs,load=loadScreenSources,readSupplement=readFile) {
  return screenWithRequiredSources(metadata,inputs,3,load,readSupplement);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [action,file,output,...input] = process.argv.slice(2);
  if (action==='capture') {
    assert(file && (!output || input.length===1),'usage: capture NEW_METADATA.json [FROM_UTC UNTIL_UTC]');
    const window = output ? {fromInclusive:output,untilExclusive:input[0]} : originalWindow;
    const query = buildRecentSeriesQuery(window);
    assert(Date.parse(window.untilExclusive)<=Date.now(),'screen only elapsed windows');
    const url = new URL('https://api.opendota.com/api/explorer');
    url.searchParams.set('sql',query);
    const headers = {Accept:'application/json'};
    if (process.env.OPENDOTA_API_KEY) headers.Authorization = 'Bearer '+process.env.OPENDOTA_API_KEY;
    const {bytes,fetchedAt} = await requestSource(url,fetch,headers);
    const capture = {window,query,fetchedAt,body:bytes.toString('utf8'),sha256:sha(bytes)};
    const rows = readPage(capture,window);
    await writeFile(file,JSON.stringify(capture)+'\n',{flag:'wx'});
    console.log(JSON.stringify({fetchedAt,rows:rows.length}));
  } else {
    assert(file && output && (action==='screen' || (action==='replay' && input.length) || (action==='replay-v2' && input.length>=2)),
      'usage: screen METADATA NEW_REPORT [REGISTRY [INVENTORY ...]] | replay METADATA NEW_REPORT REGISTRY [INVENTORY ...] | replay-v2 METADATA NEW_REPORT REGISTRY R4 [INVENTORY ...]');
    const metadata=await readFile(file);
    const inputs=await Promise.all(input.map(path=>readFile(path).catch(error=>{
      if (action==='screen' && error.code==='ENOENT') return null;
      throw error;
    })));
    let report;
    if (action==='screen') report=await currentScreen(metadata,inputs);
    else if (action==='replay-v2') report=await screenWithRequiredSources(metadata,inputs,2);
    else report=replayScreen(metadata,inputs[0],inputs.slice(1));
    const text = JSON.stringify(report,null,2)+'\n';
    await writeFile(output,text,{flag:'wx'});
    console.log(JSON.stringify({sha256:sha(text),status:report.status,reason:report.reason,message:report.message,
      maps:report.observedMaps,series:report.series?.length}));
    if (report.status==='incomplete') process.exitCode=2;
  }
}
