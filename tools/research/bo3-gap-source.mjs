import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';

export const root = new URL('../../', import.meta.url);
export const prefix = 'docs/evidence/s3-09-bo3-';
export const sourcePath = prefix + 'gap-source.json.gz';
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const studyHash = 'f299e6446559cce78ab46b75672ddf4491040a2b44b990afe6a08aa04d08c26c';
const pageSize = 250;
const numeric = (a, b) => Number(BigInt(a) - BigInt(b));
const id = s => typeof s === 'string' && /^[1-9]\d*$/.test(s);
export async function study() {
  const bytes = await readFile(new URL(prefix + 'player-history-errors.json', root));
  assert.equal(sha(bytes), studyHash);
  return JSON.parse(bytes);
}
function seconds(us) {
  const n = BigInt(us);
  assert(n > 0n && n % 1000000n === 0n && Number.isSafeInteger(Number(n / 1000000n)));
  return Number(n / 1000000n);
}
export function gaps(report) {
  return report.rows.flatMap(row => {
    const cutoff = seconds(row.cutoffAtUs);
    const last = Math.min(...row.players.map(p => seconds(p.lastCompletedAtUs)));
    if (cutoff - last < 90 * 86400) return [];
    return row.players.filter(p => seconds(p.lastCompletedAtUs) === last).map(p => {
      assert(id(p.accountId));
      return { account: p.accountId, series: row.seriesId, edition: row.edition, after: last, before: cutoff };
    });
  });
}
async function save(file, bytes) {
  const temp = new URL(file.href + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, bytes, { flag:'wx', flush:true });
    await link(temp, file);
  } finally {
    await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
}

function query(batch, cursor) {
  const values = batch.map(({account, after, before}) => '(' + account + '::bigint,' + after + ',' + before + ')').join(',');
  // Use native numeric IDs for pagination; return IDs as strings. No winner or score leaves Explorer.
  return `WITH page AS (SELECT DISTINCT m.match_id FROM (VALUES ${values}) a(account,lo,hi)
    JOIN player_matches pm ON pm.account_id=a.account JOIN matches m ON m.match_id=pm.match_id
    JOIN leagues l ON l.leagueid=m.leagueid WHERE m.match_id>${cursor} AND l.tier IN ('professional','premium')
    AND m.lobby_type=1 AND m.duration>0 AND m.radiant_win IS NOT NULL AND m.start_time<a.hi
    AND m.start_time+m.duration>a.lo AND m.start_time+m.duration<a.hi
    ORDER BY m.match_id LIMIT ${pageSize})
    SELECT m.match_id::text,m.series_id::text,m.leagueid::text,l.tier,m.lobby_type,m.start_time,m.duration,
    json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot) AS slots
    FROM page JOIN matches m ON m.match_id=page.match_id JOIN leagues l ON l.leagueid=m.leagueid
    JOIN player_matches p ON p.match_id=m.match_id
    GROUP BY m.match_id,m.series_id,m.leagueid,l.tier,m.lobby_type,m.start_time,m.duration ORDER BY m.match_id`;
}

async function capturePage(sql, dir) {
  const file = new URL(sha(sql) + '.json', dir);
  try { return JSON.parse(await readFile(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql', sql);
  for (let i = 0; i < 3; i++) {
    await delay(1100);
    const res = await fetch(url, { redirect:'error', signal:AbortSignal.timeout(60000) });
    if ((res.status === 429 || res.status >= 500) && i < 2) {
      const retry = res.headers.get('retry-after');
      const ms = retry === null ? 2000 * (i + 1) : /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
      await res.body.cancel();
      assert(Number.isFinite(ms) && ms <= 60000, 'Provider requested a later retry');
      await delay(Math.max(0,ms));
      continue;
    }
    assert.equal(res.status, 200, 'OpenDota HTTP ' + res.status);
    const raw = Buffer.from(await res.arrayBuffer()), content = raw.toString('utf8');
    assert.equal(sha(content), sha(raw));
    const body = JSON.parse(content);
    assert.equal(body.err, null, String(body.err));
    const record = { sql, fetchedAt:new Date().toISOString(), payloadSha256:sha(raw), content };
    await save(file, JSON.stringify(record));
    return record;
  }
}

export async function readSource(report, capture = false) {
  const intervals = gaps(report), all = new Map();
  for (const g of intervals) {
    const b = all.get(g.account);
    all.set(g.account,{account:g.account,after:Math.min(g.after,b?.after ?? g.after),before:Math.max(g.before,b?.before ?? g.before)});
  }
  const accounts = [...all.values()].sort((a,b) => numeric(a.account,b.account));
  assert.equal(accounts.length,50);
  const file = new URL(sourcePath,root), dir = new URL('.tools/bo3-gap-pages/',root);
  const pack = capture ? { studyHash, endpoint:'https://api.opendota.com/api/explorer', pages:[] } : JSON.parse(gunzipSync(await readFile(file)));
  assert.equal(pack.studyHash,studyHash);
  assert.equal(pack.endpoint,'https://api.opendota.com/api/explorer');
  if (capture) await mkdir(dir,{recursive:true});
  let pageIndex = 0;
  const maps = new Map();
  for (let i = 0; i < accounts.length; i += 5) {
    const batch = accounts.slice(i,i+5);
    let cursor = '0';
    for (;;) {
      const sql = query(batch,cursor);
      assert(pageIndex < 240,'source budget exhausted');
      const record = capture ? await capturePage(sql,dir) : pack.pages[pageIndex];
      assert.equal(record.sql,sql);
      assert.equal(sha(record.content),record.payloadSha256);
      assert(Number.isFinite(Date.parse(record.fetchedAt)));
      const body = JSON.parse(record.content);
      assert.equal(body.err,null);
      assert(Array.isArray(body.rows) && body.rows.length<=pageSize);
      for (const m of body.rows) {
        assert(id(m.match_id) && numeric(m.match_id,cursor)>0 && id(m.leagueid));
        assert(['premium','professional'].includes(m.tier) && m.lobby_type===1);
        assert(Number.isSafeInteger(m.start_time) && Number.isSafeInteger(m.duration) && m.duration>0);
        const end = m.start_time + m.duration;
        assert(batch.some(b => end>b.after && end<b.before && m.slots.some(s=>s[1]===b.account)));
        if (maps.has(m.match_id)) assert.deepEqual(maps.get(m.match_id),m);
        maps.set(m.match_id,m);
        cursor = m.match_id;
      }
      if (capture) pack.pages.push(record);
      pageIndex++;
      if (body.rows.length<pageSize) break;
    }
  }
  assert.equal(pageIndex,pack.pages.length);
  if (capture) await save(file,gzipSync(Buffer.from(JSON.stringify(pack))));
  return { maps, intervals, pages:pageIndex, sourceSha256:sha(await readFile(file)) };
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length===3 && ['capture','verify'].includes(process.argv[2]));
  const r=await readSource(await study(),process.argv[2]==='capture');
  console.log(r.pages,'pages,',r.maps.size,'distinct maps,',r.sourceSha256);
}
