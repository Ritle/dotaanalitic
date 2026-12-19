// Offline schedule rehearsal only. No outcomes, real enrollment or model operations.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {readOfflineSwissPages} from './audit-h2-schedule-archive.mjs';
import {compareReviewedRevisions,readSwissOrganizerReview} from './compare-h2-swiss-revisions.mjs';
import {registrationDigest} from './conditional-registration.mjs';

const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(v=>BigInt(v)<=9223372036854775807n);
const time=z.iso.datetime({precision:3});
const round=z.int().positive();
const format=z.literal([1,2,3,5]);
const planSchema=z.strictObject({
  editionId:id,stageId:id,bestOf:format,expectedMeetings:z.int().min(1).max(20),
  rounds:z.array(z.strictObject({round,cutoffAt:time.optional()})).min(1)
});
const matchSchema=z.strictObject({
  matchId:id,editionId:id,stageId:id,bestOf:format,scheduledAt:time,round:round.nullable(),
  paired:z.boolean(),teamCount:z.literal([0,1,2]),singleTeamId:id.optional(),pair:z.string().nullable()
}).transform(m=>{
  assert(m.paired===(m.teamCount===2) && (m.pair!==null)===m.paired &&
    (m.singleTeamId!==undefined)===(m.teamCount===1),'inconsistent_participants');
  if (!m.paired) return m;
  const teams=z.tuple([id,id]).parse(m.pair.split('/'));
  assert(teams[0]!==teams[1],'self_pair');
  return {...m,pair:teams.sort().join('/')};
});
const pageSchema=z.strictObject({
  fetchedAt:time,recordedAt:time,pageRows:z.int().min(0).max(20),matches:z.array(matchSchema).max(20)
});

function complete(rows,plan) {
  return rows.length===plan.expectedMeetings && rows.every(m=>m.paired && m.bestOf===plan.bestOf)
    && new Set(rows.flatMap(m=>m.pair.split('/'))).size===2*plan.expectedMeetings;
}

// Compare successive observations, including a return to the original time. Never
// advance a deadline or substitute a revised meeting in the frozen selection.
function recordRevision(state,page,m,original,identityConflict) {
  const history=state.revisions.get(m.matchId) ?? [];
  const previous=history.at(-1)?.scheduledAt ?? original.scheduledAt;
  if (previous===m.scheduledAt) return;
  const {fetchedAt,recordedAt}=page;
  history.push({fetchedAt,recordedAt,previous,scheduledAt:m.scheduledAt,
    identity:identityConflict ? 'conflict' : m.paired ? 'same_pair' : 'incomplete',
    beforeRoundCutoff:recordedAt<state.report.cutoffAt,
    beforeOriginalStart:recordedAt<original.scheduledAt,beforePreviousStart:recordedAt<previous});
  state.revisions.set(m.matchId,history);
}

function checkFrozen(state,page,rows,plan) {
  const {baseline,report}=state;
  const beforeCutoff=page.recordedAt<report.cutoffAt;
  if (beforeCutoff) {
    report.subsequentPagesBeforeCutoff++;
    if (!complete(rows,plan)) report.incompletePagesBeforeCutoff++;
  }
  // An absent row may simply have left page one. Only visible contradictions count.
  for (const m of page.matches) {
    const original=baseline.get(m.matchId);
    if (!original && m.round!==report.round) continue;
    const frozenId=m.round===report.round && m.pair ? state.pairIds.get(m.pair) : null;
    if (frozenId && frozenId!==m.matchId) state.reassigned.add(frozenId);
    const flag=reason=>{
      const key=[m.matchId,reason,beforeCutoff].join('/');
      if (state.seen.has(key)) return;
      state.seen.add(key);
      report.changes.push({matchId:m.matchId,reason,firstRecordedAt:page.recordedAt,beforeCutoff});
    };
    if (!original) { flag('unexpected_id'); continue; }
    if (m.round!==report.round) flag('round_changed');
    if (m.bestOf!==plan.bestOf) flag('format_changed');
    if (m.scheduledAt!==original.scheduledAt) flag('time_changed');
    const opponentChanged=m.paired ? m.pair!==original.pair :
      m.singleTeamId!==undefined && !original.pair.split('/').includes(m.singleTeamId);
    if (opponentChanged) flag('opponent_changed');
    recordRevision(state,page,m,original,opponentChanged || m.round!==report.round || m.bestOf!==plan.bestOf);
  }
}

function replay(input,pages) {
  const plan=planSchema.parse(input);
  const states=new Map(plan.rounds.map(({round,cutoffAt})=>[round,{
    report:{round,cutoffAt:cutoffAt ?? null,observedPages:0,waitingPages:0,waitingWithPairs:0,
      frozen:null,subsequentPagesBeforeCutoff:0,incompletePagesBeforeCutoff:0,changes:[]},
    baseline:null,seen:new Set(),provisionalIds:new Map(),revisions:new Map(),reassigned:new Set()
  }]));
  assert(states.size===plan.rounds.length,'duplicate_round');
  const bound=new Set();
  const views=z.array(pageSchema).parse(pages).sort((a,b)=>a.recordedAt.localeCompare(b.recordedAt)
    || a.fetchedAt.localeCompare(b.fetchedAt));
  let lastFetch=null;
  for (const page of views) {
    assert(page.fetchedAt<=page.recordedAt && (!lastFetch || lastFetch<page.fetchedAt),'stale_or_duplicate_capture');
    lastFetch=page.fetchedAt;
    assert(page.matches.length<=page.pageRows && new Set(page.matches.map(m=>m.matchId)).size===page.matches.length,
      'inconsistent_page');
    assert(page.matches.every(m=>m.editionId===plan.editionId && m.stageId===plan.stageId
      && m.scheduledAt>page.recordedAt),'wrong_scope_or_late_row');
    const unresolved=page.matches.some(m=>!states.has(m.round));
    for (const [n,state] of states) {
      const {report}=state;
      const rows=page.matches.filter(m=>m.round===n);
      if (rows.length) report.observedPages++;
      if (state.baseline) { checkFrozen(state,page,rows,plan); continue; }
      if (!rows.length) continue;
      // Only tighten the observed bound. Never infer the count or deadline from later pages.
      for (const {scheduledAt} of rows)
        if (!report.cutoffAt || scheduledAt<report.cutoffAt) report.cutoffAt=scheduledAt;
      if (page.recordedAt>=report.cutoffAt) continue;
      if (unresolved || !complete(rows,plan) || rows.some(m=>bound.has(m.matchId))) {
        report.waitingPages++;
        if (rows.some(m=>m.paired)) report.waitingWithPairs++;
        // Diagnostic only. Provisional observations never enter the frozen selection or its hash.
        for (const {pair,matchId} of rows) if (pair) {
          if (!state.provisionalIds.has(pair)) state.provisionalIds.set(pair,new Set());
          state.provisionalIds.get(pair).add(matchId);
        }
        continue;
      }
      const meetings=rows.map(({matchId,pair,scheduledAt})=>({matchId,pair,scheduledAt}))
        .sort((a,b)=>a.matchId.localeCompare(b.matchId));
      const receipt={fetchedAt:page.fetchedAt,recordedAt:page.recordedAt};
      report.pairsPreviouslySeenUnderOtherIds=meetings.filter(({pair,matchId})=>{
        const ids=state.provisionalIds.get(pair);
        return ids && (ids.size>1 || !ids.has(matchId));
      }).length;
      state.provisionalIds.clear();
      report.frozen={...receipt,meetingCount:meetings.length,
        sha256:registrationDigest({plan,round:n,cutoffAt:report.cutoffAt,...receipt,meetings})};
      state.baseline=new Map(meetings.map(m=>[m.matchId,m]));
      state.pairIds=new Map(meetings.map(m=>[m.pair,m.matchId]));
      for (const m of meetings) bound.add(m.matchId);
    }
  }
  const lastRecordedAt=views.at(-1)?.recordedAt ?? null;
  const rounds=Array.from(states.values(),({report:r})=>{
    const status=r.frozen ? (r.changes.length ? 'review_required' : 'frozen')
      : !r.observedPages ? 'not_observed' : lastRecordedAt>=r.cutoffAt ? 'deadline_missed' : 'awaiting_pairs';
    return {...r,status};
  });
  const report={format:'h2-swiss-round-replay-v1',plan,pageCount:views.length,lastRecordedAt,
    frozenMeetings:bound.size,rounds,identityIndependentlyVerified:false,registrationPerformed:false,
    collectionAllowed:false,scoringAllowed:false,activationAllowed:false};
  return {report,states};
}

export function replaySwissRounds(input,pages) {
  return replay(input,pages).report;
}

// Both archives contain PandaScore only. Repeated observations, even on two
// machines, are not independent organizer confirmation.
export function reviewSwissRevisions(input,pages) {
  return revisionReport(replay(input,pages));
}

export function compareSwissOrganizerRevisions(input,pages,review) {
  const replayed=replay(input,pages);
  return compareReviewedRevisions(revisionReport(replayed),replayed.states,review);
}

function revisionReport({report,states}) {
  const rounds=report.rounds.map(({round,cutoffAt,frozen,status,changes})=>{
    const {baseline,revisions,reassigned}=states.get(round);
    const ids=new Set([...changes.map(c=>c.matchId),...reassigned]);
    const reviews=[...ids].sort().map(matchId=>{
      const history=revisions.get(matchId) ?? [];
      const conflicts=new Set(changes.filter(c=>c.matchId===matchId && c.reason!=='time_changed').map(c=>c.reason));
      if (reassigned.has(matchId)) conflicts.add('pair_reassigned');
      const classification=conflicts.size ? 'identity_conflict' :
        history.some(h=>h.identity!=='same_pair') ? 'opponents_unverified' : 'time_only';
      return {matchId,classification,conflicts:[...conflicts].sort(),
        originalScheduledAt:baseline.get(matchId)?.scheduledAt ?? null,history};
    });
    return {round,cutoffAt,frozen,status,reviews};
  });
  const reviews=rounds.flatMap(r=>r.reviews);
  const revisions=reviews.flatMap(r=>r.history);
  return {...report,format:'h2-swiss-schedule-revisions-v1',rounds,source:'pandascore',
    organizerConfirmation:'missing',selectionChanged:false,
    counts:{timeOnly:reviews.filter(r=>r.classification==='time_only').length,
      opponentsUnverified:reviews.filter(r=>r.classification==='opponents_unverified').length,
      identityConflicts:reviews.filter(r=>r.classification==='identity_conflict').length,
      timeRevisions:revisions.length,atOrAfterRoundCutoff:revisions.filter(h=>!h.beforeRoundCutoff).length,
      atOrAfterOriginalStart:revisions.filter(h=>!h.beforeOriginalStart).length}};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [dump,feed,mode,...args]=process.argv.slice(2);
  assert(dump && feed && !feed.startsWith('--') && (mode==='--organizer' ?
    args.length===0 || args.length===2 : !args.length && (mode===undefined || mode==='--revisions')),
    'expected_local_dump_and_projection [--revisions | --organizer [DIRECTORY REVIEW_SHA256]]');
  const bytes=readFileSync(new URL('./player-hero-dl30-swiss-proposal.json',import.meta.url));
  const proposalSha256=createHash('sha256').update(bytes).digest('hex');
  assert.equal(proposalSha256,'5d6015e97563ed366f5ec40ec3c941c3896607b29c1e0b0735431bd5be2b55f0');
  const {scope}=JSON.parse(bytes);
  const {views,...archive}=readOfflineSwissPages(dump,feed);
  const plan={editionId:'11243',stageId:'22545',bestOf:scope.bestOf,
    expectedMeetings:scope.plannedTeams/2,rounds:scope.rounds.map(round=>({round}))};
  const run=mode==='--organizer' ? compareSwissOrganizerRevisions :
    mode==='--revisions' ? reviewSwissRevisions : replaySwissRounds;
  const result=run(plan,views,args.length ? readSwissOrganizerReview(...args) : undefined);
  assert(!result.syntheticOnly,'synthetic_review_on_real_archive');
  console.log(JSON.stringify({...result,proposalSha256,archive},null,2));
}
