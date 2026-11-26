import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget, retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';
import {sha} from './bo3-premier-details.mjs';

// The team/time condition also finds games with a missing provider series ID.
export const query = `WITH scope(edition,series,a,b,start_at) AS (VALUES
(19696,1097135,2163,7119388,1778693579),(19696,1098307,9572001,10020555,1778953080),
(19696,1099664,10150413,9895392,1779270971),(19696,1100511,8255888,10020555,1779461704),
(19719,1132142,10150413,7119388,1787192807),(19719,1132773,8255888,7119388,1787404089))
SELECT s.series::text AS target,m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,
m.duration,m.radiant_team_id::text,m.dire_team_id::text,m.radiant_win,m.lobby_type,
rt.name AS radiant_name,dt.name AS dire_name
FROM scope s JOIN matches m ON m.leagueid=s.edition AND (m.series_id=s.series OR
(m.start_time BETWEEN s.start_at-21600 AND s.start_at+21600 AND
LEAST(m.radiant_team_id,m.dire_team_id)=LEAST(s.a,s.b) AND
GREATEST(m.radiant_team_id,m.dire_team_id)=GREATEST(s.a,s.b)))
LEFT JOIN teams rt ON rt.team_id=m.radiant_team_id LEFT JOIN teams dt ON dt.team_id=m.dire_team_id
ORDER BY s.series,m.start_time,m.match_id`;

// Game 738788 in the archived PandaScore fixture lasted 2728 seconds.
// Project identifiers only. This second search does not depend on series/team/league tags.
export const tiQuery = `SELECT match_id::text,leagueid::text,series_id::text,start_time,duration,
radiant_team_id::text,dire_team_id::text FROM matches WHERE match_id BETWEEN 8959000000 AND 8959700000
AND start_time BETWEEN 1787400000 AND 1787421600 AND duration=2728 ORDER BY match_id`;
export const explorerUrl = sql => 'https://api.opendota.com/api/explorer?' + new URLSearchParams({sql});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out, mode = 'series', ...extra] = process.argv.slice(2);
  assert(out && !extra.length && ['series', 'ti-map'].includes(mode) && process.env.DATABASE_URL);
  const endpoint = explorerUrl(mode === 'series' ? query : tiQuery);
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const budget = new PostgresProviderBudget(db, {rpm: Number(process.env.OPENDOTA_RPM_BUDGET || 45),
      daily: Number(process.env.OPENDOTA_DAILY_BUDGET || 2000), monthly: Number(process.env.OPENDOTA_MONTHLY_BUDGET || 45000)});
    await budget.beforeRequest();
    const headers = {Accept: 'application/json'};
    if (process.env.OPENDOTA_API_KEY) headers.Authorization = 'Bearer ' + process.env.OPENDOTA_API_KEY;
    const response = await fetch(endpoint, {headers, redirect: 'error', signal: AbortSignal.timeout(45000)});
    const remaining = period => {
      const value = response.headers.get('x-rate-limit-remaining-' + period);
      return value !== null && /^\d+$/.test(value) ? Number(value) : null;
    };
    await budget.observe(response.status, retryAfterMilliseconds(response.headers.get('retry-after'), Date.now()),
      {minute: remaining('minute'), day: remaining('day'), month: remaining('month')});
    assert.equal(response.status, 200, 'OpenDota HTTP ' + response.status);
    const body = await response.text();
    const data = JSON.parse(body);
    assert(!data.err && data.rows.length === data.rowCount && (mode === 'ti-map' || data.rowCount > 0));
    const receipt = {format: 'bo3-six-opendota-maps-v1', endpoint, fetchedAt: new Date().toISOString(), sha256: sha(body), body};
    await writeFile(out, JSON.stringify(receipt) + '\n', {flag: 'wx'});
  } finally {
    await db.destroy();
  }
}
