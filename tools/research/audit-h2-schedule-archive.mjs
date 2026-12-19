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

export function readCacheCopy(copy) {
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
      const view = projectCache(JSON.parse(text),new Date(row.recorded_at).toISOString());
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

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [dump,...extra] = process.argv.slice(2);
  assert(dump && !extra.length,'usage: audit-h2-schedule-archive.mjs PATH_TO_DEC_3_DUMP');
  // No restore or SQL execution. Restrict the COPY stream to two schedule tables.
  const copy = execFileSync('pg_restore',['--data-only','--schema=public','-t','upcoming_source_observations',
    '-t','upcoming_page_observations','-f','-',resolve(dump)],{encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024});
  const archive = readCacheCopy(copy);
  assert.equal(archive.receiptSetSha256,'23c549d0d8d22f9ef94c03bd5f2c0f02ac2330e19d81ad485510e583d61f671c','wrong_archive');
  console.log(JSON.stringify(auditArchive(archive),null,2));
}
