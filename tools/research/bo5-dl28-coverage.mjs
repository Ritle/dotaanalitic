import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {gzipSync, gunzipSync} from 'node:zlib';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {sql} from '../../packages/db/dist/index.js';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {collect, numericReviews, scopedBindings} from './bo5-finalist-accounts.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {buildSeriesFeatures} from './series-development-core.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {pathToFileURL} from 'node:url';
import {unifiedReport} from './bo5-unified-evaluation.mjs';
import {recentForm,summarize} from './bo5-recent-form.mjs';

const pins = {
  inventory:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  prior:['.tools/bo5-expanded-history-23.json','c4383ddb0e0d16aa2be7c56e8d81ec705c81e6a3da0eec84e72728a35aa4a7d1'],
  archive:['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  gate:['.tools/bo5-dl28q-verified-gate.json','0bc1823377fa0be54ac7c0533a835b79cebba58914365dc193364897de6a21aa'],
  outcomes:['.tools/bo5-dl28q-outcomes.json','36b463f44f310e5b1b6f7257c85c5ce4c04fb2476d714c54b3a39e36641326ea']
};
const ids = ['1054258','1054474'];
const slots = [0,1,2,3,4,128,129,130,131,132];
export function checkMap(row, member, fetchedAt) {
  assert(member && row.league === '19089' && row.lobby_type === 1 && ['professional','premium'].includes(row.tier));
  for (const key of ['id','series','league','start_time','duration','radiant','dire']) assert.equal(row[key],member[key],key);
  assert.equal(typeof row.radiant_win,'boolean');
  assert(Number.isSafeInteger(row.start_time) && row.start_time > 0 && Number.isSafeInteger(row.duration) && row.duration > 0);
  assert((row.start_time + row.duration)*1000 <= Date.parse(fetchedAt));
  assert.deepEqual(row.players.map(([slot])=>slot),slots);
  const accounts = row.players.map(([,id])=>id);
  assert(accounts.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id) && BigInt(id)<4294967295n));
  assert.equal(new Set(accounts).size,10);
}

export function verifyQualifierRows(gate,outcomes) {
  const rows = verifyPage(outcomes,sourceQuery('outcomes',gate.allowed));
  assert.deepEqual(rows.map(r=>r.id).sort(),gate.allowed);
  const memberIds = JSON.parse(gate.inputs.membership.body).rows.map(r=>r.id).sort();
  assert.deepEqual(memberIds,gate.allowed,'a sibling of a research series was withheld');
  const catalogue = verifyPage(gate.inputs.editions,sourceQuery('editions',['19089']));
  for (const row of rows) checkMap(row,catalogue.find(m=>m.id===row.id),outcomes.fetchedAt);
  return rows;
}

function qualifierAccounts(rows,inventory) {
  const resolve = resolveRoster(inventory.source.identities);
  const all = [...new Set(rows.flatMap(r=>r.players.map(([,id])=>id)))].sort();
  const missing = all.filter(id=>resolve(id)?.playerId.startsWith('-'));
  return {resolve,all,missing};
}

export async function qualifierHistory(rows,inventory,file,digest,excluded) {
  const {resolve,all,missing}=qualifierAccounts(rows,inventory);
  const packed = await readFile(file);
  assert.equal(sha(packed),digest);
  const bundle = JSON.parse(gunzipSync(packed));
  assert.equal(bundle.parentHash,pins.outcomes[1]);
  assert.equal(bundle.frozenHistoryRevision,inventory.source.identityRevision);
  const reviews = numericReviews(missing,bundle.sources);
  assert.deepEqual(Object.keys(bundle.plans).sort(),[...reviews.keys()].sort());
  const original = Object.fromEntries(inventory.source.identities.filter(i=>i.provider==='opendota' && i.status==='verified')
    .map(i=>[i.externalAccountId,i.playerId]));
  const extra = scopedBindings(original,missing.map(account=>({account,batch:reviews.get(account),plan:bundle.plans[account]??null})));
  function binding(id) {
    const current = resolve(id);
    if (!current || !current.playerId.startsWith('-')) return current;
    const assigned = extra.bindings[id];
    return assigned ? {accountId:id,playerId:assigned.startsWith('steam:')?'-'+id:assigned} : null;
  }
  const existing = new Set(inventory.source.candidates.map(m=>m.matchId));
  const heldSeries = new Set(rows.filter(r=>r.players.some(([,id])=>!binding(id))).map(r=>r.series));
  const maps = rows.filter(r=>!heldSeries.has(r.series)).map(row=>{
    assert(!excluded.has(row.id) && !existing.has(row.id));
    const players = row.players.map(([,id])=>binding(id));
    return {matchId:row.id,seriesKey:'opendota:'+row.series,isPro:true,
      startedAtUs:String(BigInt(row.start_time)*1000000n),completedAtUs:String(BigInt(row.start_time+row.duration)*1000000n),
      teamA:players.slice(0,5),teamB:players.slice(5),teamAWon:row.radiant_win};
  });
  return {all,extra,maps,heldSeries,revision:bundle.revision};
}

async function main() {
  const [mode,file,digest,output] = process.argv.slice(2);
  const {inventory,prior,archive,gate,outcomes} = Object.fromEntries(await Promise.all(
    Object.entries(pins).map(async ([k,v])=>[k,await pinned(...v)])));
  const rows = verifyQualifierRows(gate,outcomes);
  if (mode==='accounts') {
    const {missing}=qualifierAccounts(rows,inventory);
    await mkdir('.tools/bo5-account-sources',{recursive:true});
    const runtime = createProviderRuntime(process.env,30);
    try {
      const state = await sql`SELECT revision FROM identity_registry_state WHERE singleton`.execute(runtime.db);
      const result = await collect(runtime.db,runtime.client,missing,state.rows[0].revision,
        '.tools/bo5-account-sources',pins.outcomes[1]);
      result.frozenHistoryRevision = inventory.source.identityRevision;
      const bytes = gzipSync(JSON.stringify(result));
      await writeFile(file,bytes,{flag:'wx'});
      console.log(sha(bytes));
    } finally {await runtime.close();}
    return;
  }
  assert(['review','cohort','form'].includes(mode));
  const {history} = prepareReleaseHistory(inventory);
  const series = archive.local.filter(s=>s.fullSeries && s.firstMapFiveEach);
  const excluded = new Set(series.flatMap(s=>s.mapIds));
  assert.equal(excluded.size,prior.excludedTargetMaps);
  const {all,extra,maps,heldSeries,revision}=await qualifierHistory(rows,inventory,file,digest,excluded);
  const fullCohort = mode!=='review';
  const formRows = [];
  const targetIds = fullCohort ? prior.full.details.map(row=>row.id) : ids;
  const finals = targetIds.map(id=>{
    const ref = prior.full.details.find(s=>s.id===id), entry = series.find(s=>s.seriesId===id);
    const first = history.maps.find(m=>m.matchId===ref.firstMap);
    const radiant = inventory.source.candidates.find(m=>m.matchId===ref.firstMap).radiantTeamId===ref.teamAId;
    const target = {seriesKey:'opendota:'+id,mapIds:entry.mapIds,firstMapId:ref.firstMap,cutoffAtUs:first.startedAtUs,
      lineupSource:'verified-map-receipt:'+first.outcomeReceiptId,selectedAtUs:first.fetchedAtUs,
      teamA:radiant?first.teamA:first.teamB,teamB:radiant?first.teamB:first.teamA};
    const old = buildSeriesFeatures(history,target,excluded);
    const used = new Set(old.history.usedMatchIds);
    assert.deepEqual([used.size,old.coverage.playersMeetingMinimum,old.coverage.minimumPlayerMaps,old.reasons],
      [ref.earlierMapsUsed,ref.playersMeetingMinimum,ref.minimumEarlierMaps,ref.reasons]);
    const additions = maps.filter(m=>BigInt(m.completedAtUs)<BigInt(target.cutoffAtUs));
    const background = history.maps.filter(m=>used.has(m.matchId));
    if (fullCohort) {
      const control = replayRolling(background,[],target,old.reasons);
      assert.equal(control.difference===null ? null : seriesCandidateProbability(eloLink(control.difference),5),
        ref.seriesProbability,'background-only replay differs from the previous probability');
      assert.equal(first.startedAtUs,String(BigInt(Date.parse(ref.start))*1000n));
    }
    const form = mode==='form' ? recentForm(target) : null;
    const scored = replayRolling([...background,...additions],[],target,old.reasons,'per_map',form?.observe);
    const players = [...old.teamA,...old.teamB].map(p=>({account:p.accountId,before:p.maps,
      after:p.maps+additions.filter(m=>[...m.teamA,...m.teamB].some(q=>q.playerId===p.playerId)).length}));
    assert.equal(Math.min(...players.map(p=>p.after)),scored.minimumPlayerMaps);
    const probability = scored.difference===null ? null : seriesCandidateProbability(eloLink(scored.difference),5);
    if (form) {
      assert(Number.isFinite(probability));
      const signals = form.finish();
      for (const p of [...signals.teamA.players,...signals.teamB.players])
        assert.equal(p.mapIds.length,Math.min(20,players.find(row=>row.account===p.account).after));
      formRows.push({id,edition:entry.name,league:entry.leagueId,start:ref.start,
        teamAId:ref.teamAId,teamBId:ref.teamBId,winner:ref.teamAWon?'A':'B',
        eloFavorite:probability===0.5?'tie':probability>0.5?'A':'B',...signals});
    }
    return {id,...(fullCohort?{firstMap:ref.firstMap,league:entry.leagueId,edition:entry.name}:{}),
      start:ref.start,teamAId:ref.teamAId,teamBId:ref.teamBId,teamAWon:ref.teamAWon,
      baselineMaps:used.size,addedMaps:additions.map(m=>m.matchId),players,
      minimum:scored.minimumPlayerMaps,playersReady:players.filter(p=>p.after>=V1_FEATURE_POLICY.minCompletedProMapsPerPlayer).length,
      reasons:scored.reasons,researchSeriesProbability:probability};
  });
  const result = {format:'bo5-dl28q-coverage-v1',developmentOnly:true,independent:false,deployable:false,
    historyAvailability:prior.historyAvailability,lineupBasis:prior.lineupBasis,pins,accountSourceSha256:digest,
    frozenHistoryRevision:inventory.source.identityRevision,previewRevision:revision,
    distinctAccounts:all.length,accounts:extra.rows,blockedSeries:[...heldSeries].sort(),finals};
  let report = result;
  if (fullCohort) {
    const qualifierReportSha = '1c94002821f45d25fcdfb2f7c7fd93493a06edeedc6a500b5d0a928a478956f8';
    const qualifierReport = await pinned('.tools/bo5-dl28q-report.json',qualifierReportSha);
    assert.equal(digest,qualifierReport.accountSourceSha256);
    assert.equal(series.length,23);
    assert.equal(finals.length,series.length);
    for (const expected of qualifierReport.finals) {
      const {firstMap,league,edition,...actual} = finals.find(row=>row.id===expected.id);
      assert.deepEqual(actual,expected,'published qualifier replay differs');
    }
    report = {...result,format:'bo5-unified-development-v1',qualifierReportSha,recipe:prior.recipe,
      excludedTargetMaps:excluded.size,...unifiedReport(prior.full.details,finals)};
  }
  if (mode==='form') {
    const parentSha = 'c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61';
    assert.equal(sha(JSON.stringify(report,null,2)+'\n'),parentSha,'unified control changed');
    const byStage = Object.fromEntries(['qualifiers','mainEvents'].map(stage=>[stage,
      summarize(formRows.filter(r=>report.groups[stage].editions.includes(r.league)))]));
    report = {format:'bo5-recent-form-v1',developmentOnly:true,independent:false,deployable:false,
      parentSha,accountSourceSha256:digest,pins,policyRegistration:'038972b',historyAvailability:prior.historyAvailability,
      lineupBasis:prior.lineupBasis,summary:summarize(formRows),byStage,rows:formRows};
  }
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),mode==='form'?report.summary:finals.map(s=>[s.id,s.playersReady,s.minimum,s.researchSeriesProbability]));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
