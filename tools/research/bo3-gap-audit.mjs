import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { verifiedSlots } from './bo3-summer-screen.mjs';
import { readSource, root, sha, study, studyHash, prefix } from './bo3-gap-source.mjs';

const output = new URL(prefix+'gap-audit.json',root);
const terminalTime = m => m.start_time + m.duration;
export function newerMaps(gap, maps) {
  return maps.filter(m => terminalTime(m)>gap.after && terminalTime(m)<gap.before &&
    m.slots.some(s=>s[1]===gap.account)).sort((a,b)=>terminalTime(b)-terminalTime(a) || Number(BigInt(b.match_id)-BigInt(a.match_id)));
}

async function inventory(slug, report, sources) {
  async function load(path, hash) {
    const bytes = await readFile(new URL(path,root));
    assert.equal(sha(bytes),hash,path);
    sources[path]=hash;
    return JSON.parse(path.endsWith('.gz')?gunzipSync(bytes):bytes);
  }
  const regPath = 'docs/evidence/s3-09-'+slug+'-bo3-registration.json';
  const reg = await load(regPath,report.sources[regPath]);
  const path = '.tools/s309-wallachia-replayed-inventory-profiles'+(slug==='wallachia'?'':'-four-edition')+'.json';
  const {inventory: snapshot, assessments, history} = prepareReleaseHistory(await load(path,reg.sources[path]));
  assert(!history.syntheticOnly);
  const excluded=new Map();
  if (slug==='wallachia') {
    const file = 'docs/evidence/s3-09-wallachia-series-registers.json.gz';
    const bundle = await load(file,reg.sources[file]);
    const graph = bundle.find(r=>r.path==='.tools/s309-wallachia-series-graph.json');
    assert.equal(sha(graph.content),graph.sha256);
    for(const m of JSON.parse(graph.content).opendota.rows) excluded.set(m.match_id,String(m.leagueid));
  } else {
    for(const [file,hash] of Object.entries(reg.sources).filter(([f])=>f.endsWith('-membership.json.gz'))) {
      const membership=await load(file,hash);
      const edition=Object.entries(reg.window.editions).find(([,v])=>v.pandaScoreEditionId===membership.catalog.data[0].id);
      assert(edition);
      for(const m of membership.maps.data) excluded.set(m.match_id,edition[0]);
    }
  }
  const registered = new Map(reg.rows.filter(r=>r.included).map(r=>[r.seriesId,r]));
  const cache = new Map();
  function exclusionReasons(series,match) {
    if(!cache.has(series)) {
      const r=registered.get(series), cutoff=BigInt(r.scenario.cutoffAtUs);
      const body={...history,maps:history.maps.filter(m=>!excluded.has(m.matchId) &&
        BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
      delete body.sourceFingerprint;
      const feature=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(r.scenario);
      assert.equal(feature.fingerprint,r.featureSha256);
      cache.set(series,new Map(feature.history.excludedMaps.map(m=>[m.matchId,m.reasons])));
    }
    return cache.get(series).get(match);
  }
  return { editions:reg.window.editionIds, registered, excluded, exclusionReasons,
    candidates:new Map(snapshot.source.candidates.map(m=>[m.matchId,m])),
    assessments:new Map(assessments.map(m=>[m.matchId,m])),
    metadata:new Map(snapshot.metadata.map(m=>[m.matchId,m])) };
}

export function reason(m,gap,scope) {
  if(scope.excluded.has(m.match_id)) {
    assert.equal(scope.excluded.get(m.match_id),m.leagueid);
    return 'held_edition_map';
  }
  const local=scope.candidates.get(m.match_id);
  if(!local) return 'absent_from_frozen_inventory';
  if(scope.metadata.get(m.match_id).leagueId!==m.leagueid ||
    BigInt(local.startedAtUs)!==BigInt(m.start_time)*1000000n ||
    local.endedAtUs===null || BigInt(local.endedAtUs)!==BigInt(terminalTime(m))*1000000n ||
    !local.players.some(p=>p.sourceAccountId===gap.account && m.slots.some(([slot,id])=>slot===p.playerSlot && id===gap.account))) {
    return 'archived_metadata_disagrees_or_incomplete';
  }
  const assessment=scope.assessments.get(m.match_id);
  if(assessment?.reasons.length) return 'archived_quality:'+assessment.reasons.join('+');
  const reasons=scope.exclusionReasons(gap.series,m.match_id);
  if(reasons?.length) return 'archived_feature_exclusion:'+reasons.join('+');
  throw Error('Unexpected eligible later archived map '+m.match_id+' in series '+gap.series);
}

function stats(rows) {
  const found=rows.filter(r=>r.latest!==null), gaps=rows.filter(r=>r.byReason.absent_from_frozen_inventory?.length);
  const held=rows.filter(r=>r.byReason.held_edition_map?.length);
  const distinct=(rs,key)=>new Set(rs.map(r=>r[key])).size;
  const series=[...new Set(rows.map(r=>r.series))];
  const mapsByReason = {};
  for(const r of rows) for(const [k,list] of Object.entries(r.byReason)) {
    const ids=mapsByReason[k]??=new Set();
    for(const id of list) ids.add(id);
  }
  return {series:series.length,accounts:distinct(rows,'account'),playerSeries:rows.length,
    coveredPlayerSeries:found.length,coveredAccounts:distinct(found,'account'),coveredSeries:distinct(found,'series'),
    seriesAllTiedPlayersCovered:series.filter(s=>rows.filter(r=>r.series===s).every(r=>r.latest)).length,
    inventoryGapSeries:distinct(gaps,'series'),inventoryGapAccounts:distinct(gaps,'account'),inventoryGapPlayerSeries:gaps.length,
    heldSeries:distinct(held,'series'),heldPlayerSeries:held.length,
    incompleteLineupMaps:new Set(rows.flatMap(r=>r.incompleteLineup)).size,
    distinctMaps:new Set(Object.values(mapsByReason).flatMap(ids=>[...ids])).size,
    mapsByReason:Object.fromEntries(Object.entries(mapsByReason).map(([k,v])=>[k,v.size]))};
}

async function build() {
  const report=await study(), source=await readSource(report), sources={};
  const scopes=await Promise.all(['wallachia','four-edition'].map(slug=>inventory(slug,report,sources)));
  const maps=[...source.maps.values()], rows=[];
  for(const gap of source.intervals) {
    const scope=scopes.find(s=>s.editions.includes(gap.edition)), target=scope.registered.get(gap.series);
    const candidates=newerMaps(gap,maps), complete=candidates.filter(m=>verifiedSlots(m.slots)), byReason={};
    for(const m of complete) {
      assert(m.series_id!==gap.series && !target.mapIds.includes(m.match_id));
      const key=reason(m,gap,scope);
      (byReason[key]??=[]).push(m.match_id);
    }
    const latest=complete[0];
    rows.push({...gap,latest:latest?{id:latest.match_id,completedAt:terminalTime(latest),
      ageDays:(gap.before-terminalTime(latest))/86400}:null,
      byReason,incompleteLineup:candidates.filter(m=>!verifiedSlots(m.slots)).map(m=>m.match_id)});
  }
  const summary=stats(rows);
  assert.equal(summary.series,134);
  assert.equal(summary.accounts,50);
  assert.equal(summary.playerSeries,290);
  return {format:'bo3-observed-history-gap-audit-v1',studySha256:studyHash,sourceSha256:source.sourceSha256,
    snapshotSources:sources,providerPages:source.pages,providerMaps:source.maps.size,summary,
    byEdition:Object.fromEntries([...new Set(rows.map(r=>r.edition))].sort().map(id=>[id,stats(rows.filter(r=>r.edition===id))])),
    scope:'OpenDota professional/premium league, tournament lobby, positive duration, recorded outcome, ten distinct numeric player accounts in legal slots. Strictly later completion and strictly before series start. Coverage limited to indexed matches.',
    retrospective:true,deployable:false,rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const mode=process.argv[2];
  assert(process.argv.length===3 && ['build','verify'].includes(mode));
  const result=await build();
  if(mode==='build') await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(result,JSON.parse(await readFile(output)));
  console.log(mode, result.summary, sha(await readFile(output)));
}
