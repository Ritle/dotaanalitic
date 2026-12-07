import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {fromKeys} from './shared-exposure.mjs';

const evidence = 'docs/evidence/s3-09-';
const inputs = {
  registry:['.tools/pc2-bo3-capacity-registry-r1.json','69166d10779f10dca7e15fab84fe291bae2031642c6bceed326dd6690f9eb48c'],
  pc1:[evidence+'series-exposure-review-r3.json','86cee1b6ad83ab110f7f0bd4f3f4b898ff92057303601e4b5a424219d52a7b18'],
  pc2:['.tools/series-pc2-offline-20261205-h2.json','ff0d3ad50f0c7cedcbf8f873d4ce3152e43900c944dfc25207e59b58b2fd6c27'],
  privateIds:['.tools/pc2-dl30-private-exposure-audited-20261123.json','94fcc4dba12cb917778c6c9603bb7a5077d77132e50674d5b4e5bef611d7d36c'],
  latest:['.tools/pc2-h2-exposure-refresh-20261205.json','3d1cc936f92cf5d0b52b524c48b403515f0dc4ad04ebebdbed820003635495be'],
  development:['.tools/s309-bo3-player-history-comparison-r2.json','b27e7d6fef5ec5318059a59c5a620933c41c1d151e939483fcb533369d4176e4'],
  policy:[evidence+'direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f'],
  modern:[evidence+'bo3-2026-candidates.json','c3ac114260db137598e7af0578acec97080dc5c55961dcf7db4264de7d483904'],
  membership:[evidence+'bo3-2026-membership-and-rosters.json','41f941d433d6f4ce19e455c23ef077d9050dffdff88ceae7b45fd2ddb8ea2082'],
  blastIX:['.tools/pc2-capacity-blast9.json','4a63bf070d8d60603eb3e8c34bd8ad3c0394a33c0d098fbb3458392f5924a430'],
  archive2020:[evidence+'bo3-2020-calendar-review.json','3d63a44a699b8789dedf082a2dc18ecdeaa7d68b5e6b56aaf40de53c48a98e40'],
  archive2021:[evidence+'bo3-2021-calendar-review.json','fe8487e36476a09b6f78661798b594471ae1dea3767687de7168b39239e7a45a'],
  archive2022:[evidence+'bo3-2022-review.json','2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223'],
  archive2023:[evidence+'bo3-2023-schedule.json','d53db176be9e077cbbd202aba1837184832d4f6c826699165ae56e0c916fb9df'],
  archive2024:[evidence+'bo3-2024-screen.json','76dcd42fff716ddc0ea5a42bda7904dda3901615275f1f76349d392cc5131703'],
  schedule2020:['.tools/pc2-capacity-2020.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47'],
  schedule2021:['.tools/pc2-capacity-2021.json','2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9'],
  schedule2022:['.tools/pc2-capacity-2022.json','f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d'],
  brackets:['.tools/pc2-capacity-tier-crosscheck.json','45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82'],
  aniMajor:[evidence+'bo3-animajor-disclosures.json','65454dab678721d272f5cf70555725c5675883b04e16068572d8f1483037b402'],
  residual2025:[evidence+'bo3-remaining-membership.json','62c75abb7d69daadda0ae31f149ed5c3d2ea89a83dab30ca0fe68cb0f9bfc8f7']
};
const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const counts = inventory => Object.fromEntries(fields.map(k => [k,inventory[k].length]));

function exposures(data) {
  const maps = [...data.development.historyEvidence, ...data.development.exclusions];
  const groups = [
    data.registry.inventory,
    ...[data.pc1,data.pc2,data.privateIds].map(r => fromKeys(r.mapIds,r.seriesKeys)),
    data.latest.recentLocalAdditions,
    {mapIds:maps.map(m=>m.matchId),openDotaSeriesIds:maps.map(m=>m.seriesKey.replace(/^opendota:/,''))
      .concat(data.development.rows.map(r=>r.seriesId)),pandaScoreMeetingIds:[]}
  ];
  return Object.fromEntries(fields.map(k=>[k,new Set(groups.flatMap(g=>g[k]))]));
}

export async function frozenExposures() {
  const keys = ['registry','pc1','pc2','privateIds','latest','development'];
  return exposures(Object.fromEntries(await Promise.all(keys.map(async k=>[k,await pinned(...inputs[k])]))));
}

export function idOverlap(ids, row) {
  return ids.pandaScoreMeetingIds.has(row.meetingId) || ids.openDotaSeriesIds.has(row.seriesId) ||
    row.mapIds.some(id=>ids.mapIds.has(id));
}

// Each finished fixture occupies exactly one row. Missing identities, membership and
// unresolved disclosure stay in the possible denominator until a protocol decides eligibility.
export function classify(row, ids, cutoff) {
  const limit = Date.parse(cutoff);
  assert(Number.isFinite(limit),'invalid release cutoff');
  if (row.technical) return 'technical';
  if (row.disclosed || idOverlap(ids,row)) return 'exposed';
  const completed = Date.parse(row.endAt);
  if (!Number.isFinite(completed)) return 'unknown_completion';
  if (completed >= limit) return 'outside_cutoff';
  if (row.mapIds.length) {
    const lastMap = Date.parse(row.lastMapEndAt);
    if (!Number.isFinite(lastMap)) return 'unknown_completion';
    if (lastMap >= limit) return 'outside_cutoff';
  }
  if (row.hold) return 'placement_hold';
  if (!row.seriesId || ![2,3].includes(row.mapIds.length) || new Set(row.mapIds).size !== row.mapIds.length ||
      row.membership !== 'verified_node') return 'membership_pending';
  return 'metadata_candidate';
}

export function legacy2023(editions, ids) {
  // An ambiguous native ID is insufficient to exclude a meeting. Only a verified
  // binding, the meeting's own ID or a previously documented exposure is decisive.
  return editions.map(e=>{
    assert.equal(e.denominator,e.meetings.length);
    const remaining = e.meetings.filter(m=>{
      const seriesId = m.parallelBinding?.seriesId ??
        (m.status==='matched_candidate' && m.candidates.length===1 ? m.candidates[0] : null);
      return m.status!=='technical' && m.status!=='previously_seen' && !idOverlap(ids,{meetingId:m.meetingId,seriesId,mapIds:[]});
    });
    return {editionId:e.leagueId,name:e.name,played:e.denominator,upperBeforeVerification:remaining.length};
  });
}

function historical(data, ids, cutoff) {
  const seenMeetings = new Set(), seenBoundSeries = new Set();
  const ani = new Set(data.aniMajor.matches.map(m=>m.meetingId));
  const result = [];
  for (const year of [2020,2021,2022]) {
    const report = data['archive'+year], source = data['schedule'+year];
    const schedules = year === 2022 ? source.base.sources.map(e=>e.source) : source.editions;
    const groups = Map.groupBy((year === 2022 ? data.brackets.metadata : source.maps).rows, m=>m.series_id);
    for (const edition of report.editions) {
      const saved = schedules.find(e=>e.leagueId===edition.leagueId && String(e.edition)===String(edition.edition));
      assert(saved && saved.meetings.rows.length === saved.meetings.total, 'missing schedule');
      const fixtures = new Map(saved.meetings.rows.map(m=>[String(m.id),m]));
      const rows = edition.matches.map(m => {
        const fixture = fixtures.get(m.meetingId);
        assert(fixture?.format === 3 && fixture.status === 'finished' && !seenMeetings.has(m.meetingId));
        seenMeetings.add(m.meetingId);
        const seriesId = m.seriesId ?? null;
        const native = seriesId ? groups.get(seriesId) : [];
        assert(native && native.every(x=>String(x.leagueid)===edition.leagueId), 'series edition mismatch');
        const mapIds = native.map(x=>x.match_id).sort();
        if (m.mapIds) assert.deepEqual(mapIds,m.mapIds.toSorted());
        if (seriesId) {
          assert(!seenBoundSeries.has(seriesId), 'series bound twice');
          seenBoundSeries.add(seriesId);
        }
        const membership = m.membership ?? (m.status === 'schedule_bound' ? 'verified_node' : 'unresolved');
        const ends = native.map(x=>(Number(x.start_time)+Number(x.duration))*1000);
        const lastMapEndAt = ends.length && native.every(x=>Number(x.start_time)>0 && Number(x.duration)>0) ?
          new Date(Math.max(...ends)).toISOString() : null;
        const row = {meetingId:m.meetingId, seriesId, mapIds, membership, endAt:fixture.endAt,lastMapEndAt,
          technical:fixture.forfeit === true || m.scheduleStatus === 'technical',
          disclosed:Boolean(m.registered || m.direct || m.status === 'previously_seen' || m.scheduleStatus === 'previously_seen' ||
            (m.disclosure && m.disclosure !== 'SCOPE_REVIEW') || ani.has(m.meetingId)),
          hold:Boolean(m.placementReview || m.finalistHold || m.disclosure === 'SCOPE_REVIEW')};
        const status = classify(row,ids,cutoff);
        return {...row,status,priorVerifiedHistory:status==='metadata_candidate' && m.fiveVerified===true};
      });
      const states = Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.status)).map(([k,v])=>[k,v.length]));
      const upper = rows.length - (states.technical??0) - (states.exposed??0) - (states.outside_cutoff??0);
      result.push({year,editionId:edition.leagueId,name:edition.name,played:rows.length,states,
        upperBeforeVerification:upper,priorVerifiedHistory:rows.filter(r=>r.priorVerifiedHistory).length,rows});
    }
  }
  return result;
}

export async function audit() {
  const data = Object.fromEntries(await Promise.all(Object.entries(inputs).map(async ([k,p])=>[k,await pinned(...p)])));
  const ids = exposures(data), cutoff = data.policy.scope.completedBefore;
  assert.equal(cutoff,'2026-11-23T12:42:00.000Z');
  const modern = data.modern.editions.filter(e=>e.scope==='tier_1_candidate' &&
    !data.policy.scope.excludedDevelopmentEditionIds.includes(e.leagueId)).map(e=>{
    const rows = e.candidates.map(c=>{
      const corrected = data.membership.membership.corrections.find(r=>r.leagueId===e.leagueId && r.seriesId===c.seriesId);
      if (corrected) assert.deepEqual(corrected.previousMapIds.toSorted(),c.mapIds.toSorted());
      const mapIds = corrected?.observedMapIds ?? c.mapIds;
      return {seriesId:c.seriesId, mapIds, exposed:idOverlap(ids,{seriesId:c.seriesId,mapIds})};
    });
    return {editionId:e.leagueId,name:e.name,editionStart:e.from,editionUntil:e.until,observedBo3:e.observedBo3,
      previouslyRemaining:rows.length,withoutKnownOverlap:rows.filter(r=>!r.exposed).length,rows};
  });
  // This saved PC1 report already contained a result for every row, including those
  // without a PandaScore binding. Project IDs and starts only. A start is never an end.
  const blast = data.blastIX.rows.map(r=>({seriesId:r.seriesId,start:r.start,meetingId:r.id,mapIds:[r.firstMap]}));
  assert.equal(blast.length,33);
  assert.equal(new Set(blast.map(r=>r.seriesId)).size,blast.length);
  const old = historical(data,ids,cutoff);
  const residual2025 = data.residual2025.editions.map(e=>({editionId:e.leagueId,observed:e.previousObservedBo3,
    screened:e.rows.length,withoutKnownOverlap:e.rows.filter(r=>!idOverlap(ids,{seriesId:r.seriesId,mapIds:r.nativeMaps})).length}));
  const latestDevelopmentEnd = data.modern.editions.filter(e=>Object.hasOwn(data.development.byEdition,e.leagueId))
    .map(e=>e.until).sort().at(-1);
  assert.equal(latestDevelopmentEnd,'2026-08-24');
  const late = modern.filter(e=>e.editionStart>=latestDevelopmentEnd && Date.parse(e.editionUntil)<=Date.parse(cutoff));
  const old2023 = legacy2023(data.archive2023.editions,ids);
  const knownRevisions = new Set(data.registry.revisions);
  for (const previous of [data.archive2020.registryRevisions,data.archive2021.registryRevisions,
    data.archive2022.revisions,data.archive2023.registryRevisions,data.archive2024.registryRevisions]) {
    assert(previous.every(id=>knownRevisions.has(id)),'shared ledger lost a prior revision');
  }
  const oldRows = old.flatMap(e=>e.rows);
  const states = Object.fromEntries(Object.entries(Object.groupBy(oldRows,r=>r.status)).map(([k,v])=>[k,v.length]));
  const upper = old.reduce((n,e)=>n+e.upperBeforeVerification,0);
  const policy = data.policy.evaluation;
  assert(data.archive2024.editions.every(e=>e.valveBo3NodesWithMaps===e.valveBo3NodesWithSeenMap && e.metadataCandidates===0));
  return {format:'bo3-independent-capacity-v1', candidateId:data.development.candidateId, cutoff,
    inputs, registryObservedAt:data.registry.observedAt,revisions:data.registry.revisions,sharedCounts:counts(data.registry.inventory),
    sharedInventorySha256:sha(JSON.stringify(data.registry.inventory)),
    unionInventorySha256:sha(JSON.stringify(Object.fromEntries(fields.map(k=>[k,[...ids[k]].sort()])))),
    thresholds:{series:policy.minimumSeriesPerFormat,editions:policy.minimumEventsPerFormat,coverage:policy.minimumCoverage},
    unionCounts:Object.fromEntries(fields.map(k=>[k,ids[k].size])),completeGlobalInventory:false,
    modern,latestDevelopmentEnd,lateReviewedOpenDotaIds:late.map(e=>e.editionId),
    blastIX:{alreadyExposed:blast.length,startedBeforeCutoff:blast.filter(r=>Date.parse(r.start)<Date.parse(cutoff)).length,
      alsoInCombinedInventory:blast.filter(r=>idOverlap(ids,r)).length},
    laterResidual:late.reduce((n,e)=>n+e.withoutKnownOverlap,0),residual2025,
    reviewed2024:{editions:data.archive2024.editions.length,played:data.archive2024.finishedBo3,metadataCandidates:0},
    reviewedV2Editions:old2023,historical:old,
    historicalTotals:{played:oldRows.length,upper,states,seriesListOnlyAmongPending:oldRows.filter(r=>r.status==='membership_pending' && r.membership==='series_list_only').length,
      metadataCandidates:states.metadata_candidate??0,priorVerifiedHistory:old.reduce((n,e)=>n+e.priorVerifiedHistory,0),
      neededIfEligibleDenominatorIsUpper:Math.max(policy.minimumSeriesPerFormat,Math.ceil(upper*policy.minimumCoverage))},
    independentlyAdmitted:0,registrationAllowed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out,...extra] = process.argv.slice(2);
  assert(out && !extra.length,'Expected an unused output path');
  const result = await audit();
  await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.historicalTotals, 'residual in reviewed later editions:',result.laterResidual);
}
