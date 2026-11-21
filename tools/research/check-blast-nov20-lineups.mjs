// Retrospective favorite for completed BLAST meetings with a pre-start roster and history snapshot.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';

const read = async path => JSON.parse(await readFile(path));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const result = await read(process.argv[2]);
const audit = await read('docs/evidence/s3-09-blast-ix-input-readiness.json');
const rosters = await read('.tools/s309-blast-ix-roster-inputs.json');
const source = (await read('docs/evidence/s3-09-wallachia-bo3-input-screen.json')).sources
  .find(r => r.path === '.tools/s309-wallachia-local-inventory-r1.json');
const bytes = await readFile(source.path);
assert.equal(sha(bytes), source.sha256);
const {history} = prepareReleaseHistory(JSON.parse(bytes));
const snapshotAt = new Date(Number(BigInt(history.snapshotAtUs) / 1000n)).toISOString();
assert(!history.syntheticOnly && history.maps.every(m => BigInt(m.completedAtUs) <= BigInt(history.snapshotAtUs)));
const build = createV1FeatureBuilder(history);
const db = new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
const rows = [];
try {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  for (const match of result.completed) {
    assert.equal(match.bestOf, 3);
    assert.equal(match.forfeit, false);
    const target = audit.rows.find(r => r.matchId === match.id);
    const stage = rosters.stageRosters.find(r => r.stageId === target.stageId);
    assert.equal(stage.source.payloadSha256, audit.sources.rosterStages.find(r => r.stageId === stage.stageId).source.payloadSha256);
    assert(stage.source.fetchedAt <= snapshotAt && snapshotAt < match.beginAt);
    assert.deepEqual(target.teamIds.slice().sort(), match.teams.map(t=>t.id).sort());
    const teams = target.teamIds.map(id => stage.teams.find(t => t.teamId === id).playerIds);
    assert(teams.every(t => t.length === 5) && new Set(teams.flat()).size === 10);
    const links = (await db.query(`SELECT DISTINCT l.external_player_id::text AS pid, l.account_id AS "accountId", l.player_id::text AS "playerId"
      FROM provider_player_links l JOIN expected_roster_catalogue_bindings b ON b.id=l.binding_id
      WHERE l.provider='pandascore' AND l.external_player_id=ANY($1::bigint[]) AND l.recorded_at<$2 AND b.recorded_at<$2
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.binding->'players') p WHERE p->>'providerPlayerId'=l.external_player_id::text
        AND p->>'identityStatus'='verified' AND p->>'accountId'=l.account_id AND p->>'playerId'=l.player_id::text)`, [teams.flat(),snapshotAt])).rows;
    const players = teams.map(t => t.flatMap(pid => {
      const matches = links.filter(l => l.pid === pid);
      return matches.length === 1 ? [{playerId:matches[0].playerId,accountId:matches[0].accountId}] : [];
    }));
    const row = {matchId:match.id, verifiedPlayers:players.map(t=>t.length), favorite:null, correct:null};
    if (players.every(t => t.length === 5) && new Set(players.flat().map(p=>p.accountId)).size === 10) {
      const features = build({schemaVersion:1,cutoffAtUs:history.snapshotAtUs,targetMatchId:null,teamA:players[0],teamB:players[1],
        lineup:{basis:'expected',source:'pandascore_tournament_roster',selectedAtUs:String(BigInt(Date.parse(stage.source.fetchedAt))*1000n),revision:stage.source.payloadSha256}});
      row.reasons = features.reasons;
      row.featureSha256 = features.fingerprint;
      row.minimumPlayerMaps = features.coverage.minimumPlayerMaps;
      if (features.status === 'ready' && features.features.eloDifference !== 0) {
        row.favorite = target.teamIds[features.features.eloDifference > 0 ? 0 : 1];
        row.correct = row.favorite === match.winner;
      }
    } else row.reasons = ['TEN_VERIFIED_IDENTITIES_REQUIRED'];
    rows.push(row);
  }
  await db.query('COMMIT');
} finally { await db.end(); }
console.log(JSON.stringify({format:'blast-nov20-retrospective-v1',snapshotAt,source,results:result,rows,
  prospectiveIssued:false,wallachiaCohort:false},null,2));
