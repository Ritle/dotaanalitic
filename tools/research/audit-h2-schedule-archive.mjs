// Read-only audit of three historical schedule projections. Never creates H2 slots.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const id = z.string().regex(/^[1-9]\d{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const clock = z.iso.datetime().transform(v => new Date(v).toISOString());
const fixture = z.strictObject({
  matchId:id, editionId:id, stageId:id, bestOf:z.literal([1,2,3,5]), scheduledAt:clock,
  round:z.int().positive().nullable(), paired:z.boolean().nullable(),
});

function page(fetchedAt, recordedAt, rows) {
  fetchedAt = clock.parse(fetchedAt);
  recordedAt = recordedAt === null ? null : clock.parse(recordedAt);
  assert(!recordedAt || fetchedAt <= recordedAt, 'receipt_before_fetch');
  const matches = z.array(fixture).min(1).parse(rows);
  assert.equal(new Set(matches.map(r => r.matchId)).size, matches.length, 'duplicate_meeting');
  assert(matches.every(r => r.scheduledAt > (recordedAt ?? fetchedAt)), 'not_strictly_future');
  return {fetchedAt, recordedAt, matches};
}

// Count collisions only among contemporaneous rows from one page, never across revisions.
export function summarizePage(snapshot) {
  const groups = new Map();
  for (const row of snapshot.matches) {
    const key = [row.editionId,row.stageId,row.bestOf,row.scheduledAt].join('/');
    groups.set(key,(groups.get(key) ?? 0)+1);
  }
  const simultaneous = [...groups.values()].filter(n => n > 1);
  return {meetings:snapshot.matches.length, simultaneousGroups:simultaneous.length,
    simultaneousMeetings:simultaneous.reduce((a,b) => a+b,0),
    minimumExplicitLinks:simultaneous.reduce((a,b) => a+b-1,0)};
}

export function readEditionPages() {
  const read = (file, digest) => {
    const bytes = readFileSync(new URL('../../docs/evidence/'+file,import.meta.url));
    assert.equal(sha(bytes),digest,'schedule_projection_changed');
    return JSON.parse(bytes);
  };
  const blast = read('s3-09-blast-ix-collected-upcoming.json',
    'cec0799e72ef4af54440bb074b3d3320831e05a59cc8b67ec4119af280d8a1c4').edition;
  assert.equal(blast.url,'https://api.pandascore.co/series/11187/matches/upcoming?page=1&per_page=100&sort=scheduled_at%2Cid');
  assert.equal(blast.total,blast.rows.length);
  assert.equal(blast.normalizedSha256,sha(JSON.stringify(blast.rows)));
  const playoffs = read('dl30-playoff-bo3-upcoming-20261208.json',
    'eaf9fee02422a8efa2152732a117408f14fcde3ce041cbbac09c67eaf6da58a5');
  assert.equal(playoffs.endpoint,'/dota2/matches?filter[serie_id]=11243&filter[status]=not_started&sort=scheduled_at,id&page=1&per_page=100');
  assert.equal(playoffs.total,String(playoffs.rows.length));
  // Only the retrieval clock survives in these two exports.
  return [
    page(blast.fetchedAt,null,blast.rows.map(({matchId,editionId,stageId,bestOf,scheduledAt,status}) => {
      assert(status === 'not_started' && editionId === '11187');
      return {matchId,editionId,stageId,bestOf,scheduledAt,round:null,paired:null};
    })),
    page(playoffs.fetchedAt,null,playoffs.rows.map(r => {
      assert.equal(r.stage,22557);
      return {matchId:r.id,editionId:'11243',stageId:String(r.stage),bestOf:r.format,scheduledAt:r.scheduledAt,round:null,paired:null};
    })),
  ];
}

export function projectCache(snapshot, recordedAt) {
  const {source,data} = snapshot;
  assert(source.provider === 'pandascore' && source.endpoint.startsWith('/dota2/matches/upcoming?'), 'wrong_feed');
  const rows = data.filter(r => ['11243','11187'].includes(r.eventSeries?.providerEventSeriesId));
  if (!rows.length) return null;
  assert.equal(source.knownAt,null,'review_new_source_clock');
  const view = page(source.fetchedAt,recordedAt,rows.map(r => {
    assert.equal(r.status,'not_started','wrong_status');
    const label = /^Round ([1-9]\d{0,2}):/.exec(r.name ?? '');
    const teams = z.array(id).max(2).parse(r.opponents.map(t => t.providerTeamId));
    assert.equal(new Set(teams).size,teams.length,'duplicate_opponent');
    return {matchId:r.providerMatchId,editionId:r.eventSeries.providerEventSeriesId,
      stageId:r.tournament.providerTournamentId,bestOf:r.seriesBestOf,scheduledAt:r.scheduledAt,
      round:label ? Number(label[1]) : null,paired:teams.length===2};
  }));
  return {...view, pageRows:data.length, endpoint:source.endpoint};
}

export function readCacheCopy(copy,project=projectCache) {
  const views = [], receipts = [];
  let columns;
  for (const line of copy.split(/\r?\n/)) {
    if (line.startsWith('COPY ')) {
      const match = /^COPY public\.upcoming_(page|source)_observations \((.+)\) FROM stdin;$/.exec(line);
      assert(match,'unexpected_table');
      columns = match[2].split(', ');
      assert(columns.includes(match[1]==='source' ? 'cache_key' : 'page'));
    } else if (line === '\\.') {
      columns = undefined;
    } else if (columns) {
      const values = line.split('\t');
      assert.equal(values.length,columns.length);
      const row = Object.fromEntries(columns.map((key,i) => [key,values[i]]));
      if (row.cache_key !== undefined && row.cache_key !== 'schedule') continue;
      const text = row.snapshot_text.replace(/\\([\\nrt])/g,(_,c) => ({'\\':'\\',n:'\n',r:'\r',t:'\t'})[c]);
      assert.equal(sha(text),row.snapshot_sha256,'snapshot_digest');
      assert(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?\+00$/.test(row.recorded_at),'expected_utc_copy');
      const view = project(JSON.parse(text),new Date(row.recorded_at).toISOString());
      receipts.push([row.cache_key ?? 'page',row.id,row.recorded_at,row.snapshot_sha256]);
      if (view) views.push(view);
    }
  }
  assert(!columns && receipts.length && views.length,'missing_or_partial_copy');
  return {views, inspected:receipts.length, receiptSetSha256:sha(JSON.stringify(receipts.sort()))};
}

export function reviewSwiss(views) {
  const pages = views.map(v => ({...v,matches:v.matches.filter(r => r.stageId==='22545' && r.editionId==='11243')}))
    .filter(v => v.matches.length).sort((a,b) => a.fetchedAt.localeCompare(b.fetchedAt));
  assert(pages.length,'missing_swiss');
  const first = pages[0];
  const signature = v => JSON.stringify(v.matches.map(({paired,...rest}) => rest).sort((a,b) => a.matchId.localeCompare(b.matchId)));
  const expected = signature(first);
  for (const v of pages) {
    assert(v.endpoint==='/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20' && v.pageRows===20,'page_scope');
    assert.equal(signature(v),expected,'swiss_schedule_changed');
  }
  return {pages:pages.length, firstFetch:first.fetchedAt, lastFetch:pages.at(-1).fetchedAt,
    firstPageFull:true, completeStageVerified:false, ...summarizePage(first),
    rounds:[...new Set(first.matches.map(r=>r.round))].sort((a,b)=>a-b).map(round => {
      const byRound = v => v.matches.filter(r=>r.round===round);
      const states = pages.map(v => ({at:v.fetchedAt,paired:byRound(v).filter(r=>r.paired).length}));
      const full = states.findIndex(s=>s.paired===byRound(first).length);
      return {round, ...summarizePage({matches:byRound(first)}),
        previousFetch:full>0 ? states[full-1] : null, firstAllObserved:states[full] ?? null,
        lastFetch:states.at(-1)};
    })};
}

export function auditArchive({views,inspected,receiptSetSha256}) {
  const [blast,playoffs] = readEditionPages();
  const baseline = new Map(blast.matches.map(r => [r.matchId,r]));
  const later = views.flatMap(v => v.matches.filter(r => r.editionId==='11187').map(r => {
    const initial = baseline.get(r.matchId);
    assert(initial && initial.stageId===r.stageId && initial.bestOf===r.bestOf && v.fetchedAt>blast.fetchedAt,'blast_scope_changed');
    return {matchId:r.matchId, original:initial.scheduledAt, observed:r.scheduledAt, fetchedAt:v.fetchedAt};
  }));
  return {format:'h2-schedule-projection-audit-v1', inspectedCachePages:inspected, receiptSetSha256,
    blast:{fetchedAt:blast.fetchedAt,...summarizePage(blast), laterObservations:later.length,
      laterDistinct:new Set(later.map(r=>r.matchId)).size, changedTimes:later.filter(r=>r.original!==r.observed)},
    dl30Playoffs:{fetchedAt:playoffs.fetchedAt,...summarizePage(playoffs)}, dl30Swiss:reviewSwiss(views),
    firstPublicationVerified:false, organizerSlotLinksVerified:false, registrationAllowed:false};
}

// The archive covers one slice of the feed. Keep even pages without Swiss rows:
// their absence from an observed page is different from a gap between captures.
export function projectSwissPage(snapshot,recordedAt) {
  const {source,data}=snapshot;
  const fetchedAt=clock.parse(source.fetchedAt);
  if (fetchedAt<'2026-12-02T00:00:00.000Z' || fetchedAt>='2026-12-08T00:00:00.000Z') return null;
  assert(source.provider==='pandascore' && source.endpoint==='/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20'
    && data.length<=20,'unexpected_swiss_page');
  const stamp=clock.parse(recordedAt);
  assert(fetchedAt<=stamp,'receipt_before_fetch');
  const selected=data.filter(r=>r.eventSeries?.providerEventSeriesId==='11243' && r.tournament.providerTournamentId==='22545');
  const view=projectCache({source,data:selected},stamp);
  const matches=(view?.matches ?? []).map((r,i)=>{
    const teams=selected[i].opponents.map(t=>t.providerTeamId).sort();
    // Compare unordered pairs locally. No team identifiers or names in the exported evidence.
    return {...r,pair:r.paired ? teams.join('/') : null,teamCount:teams.length,
      ...(teams.length===1 ? {singleTeamId:teams[0]} : {})};
  });
  return {fetchedAt,recordedAt:stamp,pageRows:data.length,matches};
}

export function swissContinuity({views,inspected,receiptSetSha256}) {
  const pages=[...views].sort((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt));
  assert(pages.length,'missing_swiss_pages');
  const histories=new Map(), pairIds=new Map();
  for (const [index,p] of pages.entries()) {
    assert(!index || pages[index-1].fetchedAt!==p.fetchedAt,'duplicate_capture_clock');
    for (const m of p.matches) {
      const entries=histories.get(m.matchId) ?? [];
      entries.push({...m,index,at:p.fetchedAt,recordedAt:p.recordedAt});
      histories.set(m.matchId,entries);
      if (m.pair && m.round!==null) {
        const key=m.round+'/'+m.pair;
        if (!pairIds.has(key)) pairIds.set(key,new Set());
        pairIds.get(key).add(m.matchId);
      }
    }
  }
  assert(histories.size,'missing_swiss');
  const meetings=[...histories].map(([matchId,entries])=>{
    const first=entries[0],last=entries.at(-1);
    const i=entries.findIndex(e=>e.paired);
    const paired=entries[i],before=entries[i-1];
    const starts=[],otherIds=new Set(),pairs=new Set();
    for (const e of entries) {
      if (starts.at(-1)?.scheduledAt!==e.scheduledAt)
        starts.push({observedAt:e.at,scheduledAt:e.scheduledAt,recordedBeforeOriginalStart:e.recordedAt<first.scheduledAt});
      if (e.pair) {
        pairs.add(e.pair);
        for (const id of pairIds.get(e.round+'/'+e.pair) ?? []) if (id!==matchId) otherIds.add(id);
      }
    }
    const missingBetween=last.index-first.index+1-entries.length;
    const missingBeforePair=paired ? paired.index-first.index-i : null;
    const following=pages[last.index+1];
    let status;
    if (i===0) status='already_paired';
    else if (paired) status=missingBeforePair ? 'transition_with_page_gap' : 'transition_observed';
    else if (!following) status='unpaired_at_archive_end';
    else if (following.fetchedAt<last.scheduledAt) status='absent_before_start';
    else status='capture_gap_across_start';
    return {matchId,roundHint:first.round,bestOf:first.bestOf,status,observations:entries.length,
      unpaired:entries.filter(e=>!e.paired).length,oneTeam:entries.filter(e=>e.teamCount===1).length,
      lastSeen:last.at,missingBetween,missingBeforePair,
      priorUnpairedAt:before?.at ?? null,firstPairedAt:paired?.at ?? null,
      firstPairedRecordedAt:paired?.recordedAt ?? null,
      stableTimeThroughPair:i>0 ? entries.slice(0,i+1).every(e=>e.scheduledAt===first.scheduledAt) : null,
      roundOrFormatChanged:entries.some(e=>e.round!==first.round || e.bestOf!==first.bestOf),
      distinctPairs:pairs.size,otherIdsForSameRoundPair:[...otherIds].sort(),
      pairDisappeared:i>=0 && entries.slice(i+1).some(e=>!e.paired),starts};
  }).sort((a,b)=>a.matchId.localeCompare(b.matchId));
  const counts={};
  for (const m of meetings) counts[m.status]=(counts[m.status] ?? 0)+1;
  const observed=meetings.filter(m=>m.status==='transition_observed');
  // The earliest originally listed start among visible IDs is only a diagnostic
  // bound. Neither a delayed start nor an incomplete page extends a real cutoff.
  const rounds=Array.from(Map.groupBy(meetings,m=>m.roundHint),([roundHint,rows])=>{
    const earliestListedStart=rows.map(m=>m.starts[0].scheduledAt).sort()[0];
    const paired=rows.filter(m=>m.firstPairedRecordedAt!==null);
    const firstFullIndex=pages.findIndex(p=>p.recordedAt<earliestListedStart &&
      rows.every(m=>p.matches.some(r=>r.matchId===m.matchId && r.paired && r.round===roundHint)));
    const full=pages[firstFullIndex];
    const assignments=new Map();
    const moves=[];
    const snapshots=pages.filter(p=>p.recordedAt<earliestListedStart);
    let subsequentPages=0,incompletePages=0,changedObservedPages=0;
    const baseline=new Map(full?.matches.filter(m=>m.round===roundHint).map(m=>[m.matchId,m]));
    for (const p of snapshots) {
      if (full && p.fetchedAt>full.fetchedAt) {
        subsequentPages++;
        const sameRound=p.matches.filter(m=>m.round===roundHint);
        if (sameRound.length!==baseline.size || sameRound.some(m=>!m.pair)) incompletePages++;
        if (sameRound.some(m=>{
          const prior=baseline.get(m.matchId);
          return !prior || (m.pair && m.pair!==prior.pair) || m.scheduledAt!==prior.scheduledAt || m.bestOf!==prior.bestOf;
        })) changedObservedPages++;
      }
      const seen=new Set();
      for (const m of p.matches.filter(m=>m.round===roundHint && m.pair)) {
        const previous=assignments.get(m.pair);
        assert(!seen.has(m.pair),'simultaneous_duplicate_pair');
        seen.add(m.pair);
        if (previous && previous!==m.matchId)
          moves.push({from:previous,to:m.matchId,observedAt:p.fetchedAt});
        assignments.set(m.pair,m.matchId);
      }
    }
    return {roundHint,visibleIds:rows.length,earliestListedStart,seenWithPair:paired.length,
      recordedBeforeEarliestListedStart:paired.filter(m=>m.firstPairedRecordedAt<earliestListedStart).length,
      firstRecordedTogether:full?.recordedAt ?? null,subsequentPages,incompletePages,changedObservedPages,moves};
  });
  const intervals=pages.slice(1).map((p,i)=>({from:pages[i].fetchedAt,to:p.fetchedAt,
    elapsedMs:Date.parse(p.fetchedAt)-Date.parse(pages[i].fetchedAt)}));
  return {format:'h2-dl30-swiss-continuity-v1',source:'pandascore',editionId:'11243',stageId:'22545',
    inspectedCachePages:inspected,receiptSetSha256,endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',
    pages:pages.length,fullPages:pages.filter(p=>p.pageRows===20).length,firstFetch:pages[0].fetchedAt,
    lastFetch:pages.at(-1).fetchedAt,longestInterval:intervals.sort((a,b)=>b.elapsedMs-a.elapsedMs)[0] ?? null,
    distinctMeetings:meetings.length,counts,rounds,
    unchangedTimeThroughPair:observed.filter(m=>m.stableTimeThroughPair).length,
    changedTimeIds:meetings.filter(m=>m.starts.length>1).map(m=>m.matchId),
    completeStageVerified:false,firstPublicationVerified:false,identityIndependentlyVerified:false,
    registrationAllowed:false,meetings};
}

// The server and PC1 can record the same PandaScore response at different times.
// Use the original server receipt on overlap. Compare all relevant rows first.
function combineSwissPages(archive,records) {
  const local=new Map(archive.views.map(p=>[p.fetchedAt,p]));
  assert(local.size===archive.views.length,'duplicate_local_capture');
  const pages=new Map(),receipts=[];
  let overlap=0,lateRows=0;
  for (const {id:pageId,recordedAt,sha:digest,snapshot} of records) {
    const {source,data}=snapshot;
    const time=clock.parse(source.fetchedAt);
    assert(time>='2026-12-04T00:00:00.000Z' && time<'2026-12-08T00:00:00.000Z' && !pages.has(time),
      'invalid_server_capture');
    assert(Date.parse(recordedAt)-Date.parse(time)<300000,'stale_server_capture');
    const filtered=data.map(m=>{
      if (m.eventSeries?.providerEventSeriesId!=='11243' || m.tournament.providerTournamentId!=='22545') return {};
      assert(m.status==='not_started','wrong_status');
      if (clock.parse(m.scheduledAt)>recordedAt) return m;
      lateRows++;
      return {};
    });
    const view=projectSwissPage({source,data:filtered},recordedAt);
    const previous=local.get(time);
    if (previous) {
      const signature=p=>sha(JSON.stringify([...p.matches].sort((a,b)=>a.matchId.localeCompare(b.matchId))));
      assert(signature(previous)===signature(view) && previous.pageRows===view.pageRows,'conflicting_capture');
      overlap++;
    }
    pages.set(time,view);
    receipts.push([id.parse(pageId),time,recordedAt,z.string().regex(/^[a-f0-9]{64}$/).parse(digest)]);
  }
  const combined=new Map([...local,...pages]);
  return {views:[...combined.values()],localPages:local.size,serverPages:pages.size,overlap,
    lateServerRowsRemoved:lateRows,serverReceiptsSha256:sha(JSON.stringify(receipts.sort()))};
}

export function mergeSwissFeed(archive,records) {
  const {views,...metadata}=combineSwissPages(archive,records);
  return {...swissContinuity({...archive,views}),...metadata,localOnlyCounts:swissContinuity(archive).counts};
}

// Explicit operator-only replay. Read normalized upcoming pages, never request provider data.
async function readSharedSwissFeed() {
  const {default:pg}=await import('../../packages/db/node_modules/pg/lib/index.js');
  const raw=process.env.PANDASCORE_SHARED_DATABASE_URL;
  assert(raw && URL.canParse(raw),'missing_operator_url');
  const url=new URL(raw);
  assert(['postgres:','postgresql:'].includes(url.protocol) && ['127.0.0.1','localhost'].includes(url.hostname) &&
    url.pathname==='/dota_operations_stage','unexpected_operator_url');
  const db=new pg.Client({host:'127.0.0.1',port:Number(url.port || 5432),database:'dota_operations_stage',
    user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),
    connectionTimeoutMillis:10000,statement_timeout:30000});
  try {
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows}=await db.query(`SELECT id::text,recorded_at,fetched_at,snapshot_text,snapshot_sha256
      FROM schedule_feed.pages WHERE fetched_at>='2026-12-04T00:00:00Z' AND fetched_at<'2026-12-08T00:00:00Z'
      ORDER BY fetched_at`);
    await db.query('ROLLBACK');
    const records=rows.map(r=>{
      assert(sha(r.snapshot_text)===r.snapshot_sha256,'invalid_server_snapshot');
      const {source,data}=JSON.parse(r.snapshot_text);
      assert(source.fetchedAt===r.fetched_at.toISOString(),'server_time_mismatch');
      const selected=data.filter(m=>m.eventSeries?.providerEventSeriesId==='11243' && m.tournament.providerTournamentId==='22545');
      const matches=selected.map(m=>({eventSeries:{providerEventSeriesId:'11243'},tournament:{providerTournamentId:'22545'},
        providerMatchId:m.providerMatchId,status:m.status,name:m.name?.match(/^Round [1-9]\d*:/)?.[0]??'',
        scheduledAt:m.scheduledAt,seriesBestOf:m.seriesBestOf,opponents:m.opponents.map(t=>({providerTeamId:t.providerTeamId}))}));
      return {id:r.id,recordedAt:r.recorded_at.toISOString(),sha:r.snapshot_sha256,
        snapshot:{source:{provider:source.provider,fetchedAt:source.fetchedAt,knownAt:source.knownAt,endpoint:source.endpoint},
          data:matches.concat(Array(data.length-selected.length).fill({}))}};
    });
    return Buffer.from(JSON.stringify(records));
  } catch {
    throw new Error('shared_schedule_read_or_verification_failed');
  } finally { await db.end(); }
}

function loadCache(dump,swiss) {
  // No restore or SQL execution. Restrict the COPY stream to two schedule tables.
  const copy = execFileSync('pg_restore',['--data-only','--schema=public','-t','upcoming_source_observations',
    '-t','upcoming_page_observations','-f','-',resolve(dump)],{encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024});
  const archive=readCacheCopy(copy,swiss ? projectSwissPage : projectCache);
  const expected=swiss ? '2df42b512120447c3dd3f3cf8916c1a8429431fb1e73bb3b9687049cb7c2a84c'
    : '23c549d0d8d22f9ef94c03bd5f2c0f02ac2330e19d81ad485510e583d61f671c';
  assert.equal(archive.receiptSetSha256,expected,'wrong_archive');
  return archive;
}

function pinnedFeed(bytes) {
  assert.equal(sha(bytes),'a2ee3ae99be39e3efb8dbf29386ba07f472691756511f46086a3c51e90aa7e1f','wrong_server_projection');
  return JSON.parse(bytes);
}

export function readOfflineSwissPages(dump,feed) {
  const archive=loadCache(dump,true);
  return {receiptSetSha256:archive.receiptSetSha256,...combineSwissPages(archive,pinnedFeed(readFileSync(feed)))};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [dump,mode,feed,...extra] = process.argv.slice(2);
  assert(dump && !extra.length && (mode===undefined || mode==='--swiss') && feed!=='',
    'usage: audit-h2-schedule-archive.mjs PATH_TO_DUMP [--swiss [SERVER_PROJECTION | --server]]');
  const swiss=mode==='--swiss';
  const archive=loadCache(dump,swiss);
  if (feed) {
    const bytes=feed==='--server' ? await readSharedSwissFeed() : readFileSync(feed);
    console.log(JSON.stringify(mergeSwissFeed(archive,pinnedFeed(bytes)),null,2));
  } else console.log(JSON.stringify(swiss ? swissContinuity(archive) : auditArchive(archive),null,2));
}
