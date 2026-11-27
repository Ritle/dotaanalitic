// Prospective development inputs only. The roster is expected; actual picks are verified separately.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';
import {RankedPracticeService} from '../../apps/api/dist/modules/catalog/ranked-practice.js';
import {readConfig} from '../../apps/api/dist/config.js';

const config=readConfig();
assert(config.RANKED_PRACTICE_ENABLED,'ranked_practice_disabled');
const db=createDatabase(process.env.DATABASE_URL);
const fixtureIds=['1816497','1816500'];
try {
  const {snapshot,status}=await new UpcomingService(db,config.PANDASCORE_API_TOKEN).schedule(true);
  assert(status==='ready' && snapshot,'schedule_unavailable');
  const ranked=new RankedPracticeService(db,config);
  const fixtures=[],players=[];
  const accounts=new Set();
  for(const fixtureId of fixtureIds){
    const match=snapshot.data.find(m=>m.providerMatchId===fixtureId);
    assert(match?.status==='not_started' && match.tournament.providerTournamentId==='22472' &&
      Date.parse(match.scheduledAt)>Date.now() && match.opponents.length===2,'fixture_not_eligible');
    fixtures.push({fixtureId,scheduledAt:match.scheduledAt,opponents:match.opponents});
    for(const team of match.opponents){
      const {rows:[row]}=await sql`SELECT b.id::text,b.binding,b.request FROM expected_roster_catalogue_bindings b
        JOIN app_users u ON u.id=b.owner_user_id AND u.is_active AND u.account_role='owner'
        WHERE provider_team_id=${team.providerTeamId} ORDER BY recorded_at DESC,id DESC LIMIT 1`.execute(db);
      assert(row?.binding.usable && row.request.confirmedByOwner && row.binding.providerTeamId===team.providerTeamId &&
        row.binding.players.length===5 && row.request.rosterSha256===row.binding.source.rosterSha256,'unconfirmed_five');
      for(const p of row.binding.players){
        const playerId=p.localPlayerId??p.playerId;
        assert(p.identityStatus==='verified' && !accounts.has(p.accountId) &&
          /^[1-9]\d*$/.test(playerId) && row.request.players.some(s=>s.accountId===p.accountId &&
            (!s.localPlayerId || s.localPlayerId===playerId)),'invalid_expected_account');
        accounts.add(p.accountId);
        players.push({fixtureId,teamId:team.providerTeamId,bindingId:row.id,playerId,accountId:p.accountId,name:p.name});
      }
    }
  }
  let paused=false;
  for(const player of players){
    const request={provider:'opendota',playerId:player.playerId};
    let report=await ranked.report({...request,refresh:false});
    if(report.accountId!==player.accountId){player.status='identity_changed';continue;}
    if(Date.now()>=Date.parse(fixtures.find(f=>f.fixtureId===player.fixtureId).scheduledAt)){player.status='fixture_started';continue;}
    if(!paused && (!report.observation || report.stale)) report=await ranked.report({...request,refresh:true});
    if(report.accountId!==player.accountId){player.status='identity_changed';continue;}
    if(report.reason==='cooldown' || report.reason==='source_rate_limited') paused=true;
    Object.assign(player,{status:report.status,reason:report.reason,stale:report.stale,observationId:report.observationId});
    if(!report.observationId || !report.heroSummary || report.stale) continue;
    const {rows:[saved]}=await sql`SELECT recorded_at FROM ranked_practice_observations WHERE id=${report.observationId}`.execute(db);
    Object.assign(player,{recordedAt:saved.recorded_at.toISOString(),fetchedAt:report.observation.fetchedAt,
      fromAt:report.observation.fromAt,cutoffAt:report.observation.cutoffAt,coverage:report.observation.coverage,
      receipts:report.observation.receipts,games:report.heroSummary.games,heroes:report.heroSummary.heroes});
  }
  console.log(JSON.stringify({format:'h2-ranked-blast-pilot-v1',purpose:'development_coverage',tournamentId:'22472',
    scheduleSource:snapshot.source,fixtureIds,fixtures,players,finishedAt:new Date().toISOString(),
    accountsSha256:createHash('sha256').update(JSON.stringify([...accounts].sort())).digest('hex')},null,2));
} finally {await db.destroy();}
