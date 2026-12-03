import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {pinned} from './bo3-premier-details.mjs';

const [output, clockPath, clockDigest, ...extra] = process.argv.slice(2);
assert(output && !extra.length && ((clockPath === undefined && clockDigest === undefined) ||
  (clockPath && /^[a-f0-9]{64}$/.test(clockDigest))), 'expected a new output file and optional CLOCKS SHA256');
const pairs = await pinned('.tools/dl30-round2-first-pairing-review-r1.json',
  'f4f6f9fa26931fffbe86cf3bc1e88517515751fa1efdebba1762bed4d7275bb0');
const clocks = await pinned(clockPath ?? '.tools/dl30-round2-starts-audit-r1.json',
  clockDigest ?? 'e442dc4f6e3623cea13d67e0dac7ac369d7c441e111d34ee6f280e3a3af7a80c');
assert.equal(clocks.format,'dl30-round2-starts-v1');
assert(Number.isFinite(Date.parse(clocks.fetchedAt)));
const initialIds = pairs.meetings.flatMap(m => m.teams.map(t => t.bindingId));
const rows = await readSnapshot(process.env.DATABASE_URL, async db => (await db.query(`
  SELECT b.id, b.team_id AS "teamId", b.provider_team_id AS "providerTeamId", b.revision,
    to_char(b.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
    b.binding->'usable' AS usable,
    (SELECT jsonb_agg(jsonb_build_object('id',p->>'providerPlayerId','playerId',p->>'playerId',
       'accountId',p->>'accountId','identityStatus',p->>'identityStatus') ORDER BY pos)
     FROM jsonb_array_elements(b.binding->'players') WITH ORDINALITY AS members(p,pos)) AS players
  FROM expected_roster_catalogue_bindings initial
  JOIN expected_roster_catalogue_bindings b ON b.owner_user_id=initial.owner_user_id
    AND b.provider_team_id=initial.provider_team_id AND b.revision>=initial.revision
  WHERE initial.id=ANY($1::bigint[]) AND b.recorded_at<$2::timestamptz
  ORDER BY b.provider_team_id,b.revision`, [initialIds,clocks.fetchedAt])).rows);
assert(initialIds.every(id => rows.some(r => r.id === id)), 'missing original binding');
await writeFile(output, JSON.stringify(rows,null,2)+'\n', {flag:'wx'});
console.log(rows.length, 'binding revisions');
