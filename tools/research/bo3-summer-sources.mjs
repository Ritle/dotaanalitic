// Only expose map membership, native slots and the first observed lineup.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const sql = `WITH games AS (
 SELECT leagueid, match_id, series_id, series_type, start_time,
 row_number() OVER (PARTITION BY leagueid,series_id ORDER BY start_time,match_id) AS ordinal
 FROM matches WHERE leagueid IN (18359,18375) AND start_time >= 1751328000 AND start_time < 1754352000
) SELECT leagueid, match_id::text, series_id::text, series_type, start_time,
 CASE WHEN ordinal=1 AND series_type=1 AND series_id>0 THEN
 (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
 FROM player_matches p WHERE p.match_id=g.match_id) END AS lineup
 FROM games g ORDER BY leagueid,start_time,match_id LIMIT 1001`;

async function capture(url, project) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.length < 16000000);
  return { url: String(url), fetchedAt: new Date().toISOString(),
    sha256: createHash('sha256').update(bytes).digest('hex'), rows: project(JSON.parse(bytes)) };
}
const url = new URL('https://api.opendota.com/api/explorer');
url.searchParams.set('sql', sql);
const openDota = await capture(url, body => {
  assert.equal(body.err, null);
  assert(body.rows.length > 0 && body.rows.length < 1001);
  for (const row of body.rows) assert.deepEqual(Object.keys(row).sort(), ['leagueid','lineup','match_id','series_id','series_type','start_time']);
  return body.rows;
});
const valve = {};
for (const league of ['18359','18375']) {
  const url = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=' + league + '&delay_seconds=0';
  valve[league] = await capture(url, body => {
    assert.equal(String(body.info.league_id), league);
    const nodes = [];
    function visit(obj) {
      if (!obj || typeof obj !== 'object') return;
      if ('node_type' in obj && 'node_id' in obj) {
        if (obj.node_type === 2 && obj.has_started && obj.is_completed)
          nodes.push({ nodeId: obj.node_id, seriesId: String(obj.series_id), maps: (obj.matches ?? []).map(m => String(m.match_id)) });
        return;
      }
      for (const value of Object.values(obj)) visit(value);
    }
    visit(body.node_groups);
    return { name: body.info.name, nodes, series: (body.series_infos ?? []).filter(s => s.series_type === 1)
      .map(s => ({ id: String(s.series_id), maps: s.match_ids.map(String), start: s.start_time })) };
  });
}
const source = { format: 'bo3-summer-2025-source-projection-v1', openDota, valve };
await writeFile('docs/evidence/s3-09-bo3-summer-sources.json.gz', gzipSync(JSON.stringify(source)), { flag: 'wx' });
console.log('OpenDota maps', openDota.rows.length);
for (const [id, capture] of Object.entries(valve)) console.log(id, capture.rows.name, capture.rows.nodes.length, capture.rows.series.length);
