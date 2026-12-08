import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {catalogueTeamCandidate} from '../../packages/ingestion/dist/index.js';
import {chooseFive} from './dl30-playoff-bo3.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import registry from '../../apps/api/src/modules/upcoming/reviewed-stage-organizations.json' with {type:'json'};
import stage from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import inventory from '../../docs/evidence/dl30-first-two-rounds-local-import-audit.json' with {type:'json'};

async function pinnedJson(file,expected){
  const bytes=await readFile(file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expected,'unexpected source revision');
  return JSON.parse(bytes);
}

// Inspect numeric account overlap on both sides of earlier professional maps.
// Return every matching organization, including alternatives from earlier tournaments.
async function earlierOrganizations(tx,five,cutoff){
  const accounts=five.players.map(p=>p.accountId);
  const {rows}=await sql`WITH maps AS (
    SELECT m.id,m.started_at,m.radiant_team_id,m.dire_team_id
    FROM matches m WHERE m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_team_id<>m.dire_team_id
    AND m.duration_seconds>0 AND m.started_at>=${cutoff}::timestamptz-interval '45 days'
    AND m.started_at+make_interval(secs=>m.duration_seconds)<${cutoff}::timestamptz
  ), sides AS (
    SELECT m.id,m.started_at,t.opendota_team_id AS native,count(*)::int AS common
    FROM maps m JOIN match_players p ON p.match_id=m.id
    JOIN teams t ON t.id=CASE WHEN p.player_slot BETWEEN 0 AND 4 AND p.side='radiant' THEN m.radiant_team_id
      WHEN p.player_slot BETWEEN 128 AND 132 AND p.side='dire' THEN m.dire_team_id END
    WHERE p.source_account_id=ANY(${accounts}::bigint[]) AND t.opendota_team_id IS NOT NULL
    AND (SELECT count(DISTINCT mp.source_account_id) FROM match_players mp WHERE mp.match_id=m.id
      AND ((mp.player_slot BETWEEN 0 AND 4 AND mp.side='radiant') OR (mp.player_slot BETWEEN 128 AND 132 AND mp.side='dire'))
      AND mp.source_account_id BETWEEN 1 AND 4294967294)=10
    GROUP BY m.id,m.started_at,t.opendota_team_id HAVING count(*)>=4
  ) SELECT native,count(*)::int AS maps,max(common) AS "maxCommon",
    (array_agg(id::text ORDER BY common DESC,started_at DESC,id DESC))[1:2] AS examples
    FROM sides GROUP BY native ORDER BY native`.execute(tx);
  return rows;
}

const [inputDir,...extra]=process.argv.slice(2);
assert(inputDir && !extra.length,'usage: review-dl30-playoff-organizations.mjs FROZEN_INPUT_DIRECTORY');
const scheduleSha='eaf9fee02422a8efa2152732a117408f14fcde3ce041cbbac09c67eaf6da58a5';
const [schedule,bindings,identities]=await Promise.all([
  pinnedJson(new URL('../../docs/evidence/dl30-playoff-bo3-upcoming-20261208.json',import.meta.url),scheduleSha),
  pinnedJson(resolve(inputDir,'dl30-round2-bindings-audit-r1.json'),policy.bindingsSha),
  pinnedJson(resolve(inputDir,'bo3-identity-1452.json'),policy.identitySha)
]);
const swiss=registry[stage.stage],{owners}=verifiedLinks(identities);
assert.equal(swiss.leagueId,stage.league);
assert.equal(swiss.evidenceSha256,stage.sourceSha256);
assert(Date.parse(swiss.reviewedAt)<Date.parse(schedule.fetchedAt));
assert(Date.parse(inventory.checkedAt)<Date.parse(schedule.fetchedAt));
const db=createDatabase(process.env.DATABASE_URL);
try{
  const teams=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {rows:users}=await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx);
    assert.equal(users.length,1);
    const result=[];
    for(const fixture of schedule.rows.filter(r=>policy.slots.includes(r.id) && r.teams.length)){
      assert.equal(String(fixture.stage),policy.stage);
      assert.equal(fixture.format,3);
      assert.equal(fixture.teams.length,2);
      for(const entry of fixture.teams){
        const panda=String(entry.id),proof=swiss.teams[panda],native=stage.teams[panda];
        assert(native && proof?.externalTeamId===native && proof.matchIds.length && new Set(proof.matchIds).size===proof.matchIds.length);
        const audited=inventory.teams.filter(t=>t.teamId===native);
        assert(audited.length===1 && proof.matchIds.every(id=>audited[0].completedMapIds.includes(id)));
        const five=chooseFive(bindings,panda,owners,Date.parse(schedule.fetchedAt));
        assert(five && new Set(five.players.map(p=>p.accountId)).size===5);
        const {rows:[binding]}=await sql`SELECT binding->'source'->'team' AS source FROM expected_roster_catalogue_bindings
          WHERE owner_user_id=${users[0].id} AND provider_team_id=${panda} AND revision=${five.revision}
          AND recorded_at<${schedule.fetchedAt}::timestamptz`.execute(tx);
        assert(binding,'missing corresponding local lineup revision');
        let linkedProfile=null;
        if(binding.source?.provider==='opendota'){
          assert.equal(binding.source.externalTeamId,native,'conflicting explicit organization');
          const {rows:[cache]}=await sql`SELECT observation FROM roster_catalogue_cache WHERE source_key=${'team:'+native}`.execute(tx);
          const obs=cache?.observation;
          if(obs && obs.source.payloadSha256===binding.source.payloadSha256 && Date.parse(obs.source.fetchedAt)<Date.parse(schedule.fetchedAt)){
            assert.equal(catalogueTeamCandidate(obs,native)?.id,native);
            linkedProfile=obs.source.payloadSha256;
          }
        }
        result.push({fixture:fixture.id,name:entry.name,panda,native,swissMapIds:proof.matchIds,
          bindingRevision:five.revision,linkedProfileSha256:linkedProfile,
          earlierOrganizations:await earlierOrganizations(tx,five,schedule.fetchedAt)});
      }
    }
    assert(new Set(result.map(t=>t.panda)).size===result.length && new Set(result.map(t=>t.native)).size===result.length);
    return result;
  });
  console.log(JSON.stringify({format:'dl30-playoff-organization-review-v1',scope:'proposal_for_playoff_stage_only',
    edition:policy.edition,stage:policy.stage,league:stage.league,sourceStage:stage.stage,swissReviewSha256:stage.sourceSha256,
    scheduleSha256:scheduleSha,bindingsSha256:policy.bindingsSha,identitySha256:policy.identitySha,cutoff:schedule.fetchedAt,teams},null,2));
}finally{await db.destroy();}
