import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDatabase, sql } from '../../packages/db/dist/index.js';
import { valveMembershipSource } from './series-membership-core.mjs';

const report = new URL('../../docs/evidence/s3-09-essence-prematch.json', import.meta.url);
const original = new URL('../../docs/evidence/s3-05-essence-first-forecast.json', import.meta.url);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ordered = ids => [...ids].sort();
// DotaScore explicitly lists the three native IDs and labels Aurora as first-map Radiant.
const card = {
  url: 'https://dotascore.org/matches/gamerlegion-vs-aurora-gaming-1win-essence-iii-2026-11-12-4692',
  mapIds: ['9086875606', '9086957012', '9087068600'],
  firstRadiant: '133882', firstDire: '137588',
};

async function localEvidence(db) {
  const { forecast } = JSON.parse(await readFile(original));
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const [snapshot] = (await sql`SELECT snapshot_text FROM v1_runtime_snapshots
      WHERE prediction_id=${forecast.id}`.execute(tx)).rows;
    assert.equal(sha(snapshot.snapshot_text), forecast.snapshotSha256);
    const s = JSON.parse(snapshot.snapshot_text);
    assert.equal(s.issuedAt, forecast.issuedAt);
    assert.equal(s.status, 'done');
    const real = s.request.realTarget;
    assert.equal(real.providerMatchId, '1793320');
    assert.equal(real.mapNumber, 1);
    const [target] = (await sql`SELECT record_text FROM v1_schedule_targets
      WHERE request_id=${real.targetRequestId} AND provider_match_id=1793320`.execute(tx)).rows;
    assert.equal(sha(target.record_text), real.targetSha256);
    const t = JSON.parse(target.record_text);
    assert.deepEqual(t, s.targetReview.scheduleBinding.target.record);
    assert.equal(t.observation.match.seriesBestOf, 3);
    assert.equal(t.observation.match.status, 'not_started');
    assert.equal(s.scenario.source, 'manual');
    assert.equal(s.scenario.input.confirmedByOwner, true);
    assert.equal(s.request.purpose, 'real_map');
    const teams = ['A','B'].map(side => {
      assert.equal(s.scenario.input['team'+side+'Id'], t.request['team'+side+'Id']);
      const lineup = s.features.scenario['team'+side];
      const playerIds = s.scenario.input['lineup'+side].map(p=>p.playerId);
      assert.deepEqual(ordered(playerIds), ordered(lineup.map(p=>p.playerId)));
      return {providerTeamId:t.request['providerTeam'+side+'Id'], lineup};
    });
    const selected = teams.flatMap(t=>t.lineup);
    const links = s.source.source.identities.filter(i=>i.provider==='opendota' &&
      selected.some(p=>p.playerId===i.playerId || p.accountId===i.externalAccountId))
      .map(({playerId,externalAccountId,status,knownAt,fetchedAt,observationId}) =>
        ({playerId,accountId:externalAccountId,status,knownAt,fetchedAt,observationId}));
    const [terminal] = (await sql`SELECT observation_text,observation_sha256 FROM journal_provider_result_receipts
      WHERE provider_match_id=1793320 AND terminal ORDER BY recorded_at,id LIMIT 1`.execute(tx)).rows;
    assert.equal(sha(terminal.observation_text), terminal.observation_sha256);
    const {source,data} = JSON.parse(terminal.observation_text);
    assert.equal(String(data.id), real.providerMatchId);
    assert.equal(String(data.serie_id), t.observation.match.eventSeries.providerEventSeriesId);
    assert.equal(String(data.tournament_id), t.observation.match.tournament.providerTournamentId);
    assert.equal(data.status, 'finished');
    assert.equal(data.number_of_games, 3);
    assert.equal(data.forfeit, false);
    assert.deepEqual(ordered(data.opponents.map(t=>String(t.opponent.id))), ordered(teams.map(t=>t.providerTeamId)));
    const games = data.games.map(g=>{
      assert(g.match_id===data.id && g.finished===true && g.forfeit===false);
      return {id:String(g.id),position:g.position,beginAt:g.begin_at,duration:g.length,winner:String(g.winner.id)};
    }).sort((a,b)=>a.position-b.position);
    return {predictionId:forecast.id, snapshotSha256:forecast.snapshotSha256,targetSha256:real.targetSha256,
      matchId:real.providerMatchId, scenarioId:s.scenario.id,revision:s.scenario.revision,
      scheduleFetchedAt:t.observation.fetchedAt,scheduleRecordedAt:t.observation.recordedAt,targetSelectedAt:t.selectedAt,
      lineupKnownAt:s.scenario.knownAt,lineupRecordedAt:s.scenario.recordedAt,issuedAt:s.issuedAt,teams,links,
      terminal:{receiptSha256:terminal.observation_sha256,source,games}};
  });
}

export function audit({local, valve, first, listing}) {
  assert.deepEqual(listing, card);
  const {node, seriesInfo} = valve;
  assert.equal(node.leagueId,'20486');
  assert.equal(node.providerSeriesId,'1167468');
  assert.equal(node.bestOf,3);
  assert.deepEqual(node.reasons,[]);
  assert.deepEqual(node.mapIds,listing.mapIds);
  assert.deepEqual(seriesInfo.match_ids,node.mapIds);
  assert.equal(String(seriesInfo.series_id),node.providerSeriesId);
  const games = local.terminal.games;
  assert.deepEqual(games.map(g=>g.position),[1,2,3]);
  assert.deepEqual(node.matches.map(m=>m.id),listing.mapIds);
  assert.deepEqual(games.map(g=>g.duration),node.matches.map(m=>m.duration));
  assert.deepEqual(first.map(p=>p.player_slot),[0,1,2,3,4,128,129,130,131,132]);
  const start = seriesInfo.start_time*1000;
  const nativeByProvider = new Map([[listing.firstRadiant,first[0].radiant_team_id],[listing.firstDire,first[0].dire_team_id]]);
  assert.deepEqual(ordered(nativeByProvider.values()),ordered(node.teams));
  assert.deepEqual(games.map(g=>nativeByProvider.get(g.winner)),node.matches.map(m=>m.winner));
  for (const p of first) {
    assert.equal(p.start_time*1000,start);
    assert.equal(p.match_id,node.mapIds[0]); assert.equal(p.series_id,node.providerSeriesId);
    assert.equal(p.leagueid,node.leagueId); assert.equal(p.series_type,1);
    assert.equal(p.duration,games[0].duration);
    assert.equal(p.radiant_team_id,nativeByProvider.get(listing.firstRadiant));
    assert.equal(p.dire_team_id,nativeByProvider.get(listing.firstDire));
    assert.equal(typeof p.radiant_win,'boolean');
    assert.equal(p.radiant_win?p.radiant_team_id:p.dire_team_id,node.matches[0].winner);
    assert(/^[1-9]\d*$/.test(p.account_id) && BigInt(p.account_id)<4294967295n);
  }
  const cutoff=Math.min(start,Date.parse(games[0].beginAt));
  const clocks=[local.scheduleFetchedAt,local.scheduleRecordedAt,local.targetSelectedAt,
    local.lineupRecordedAt,local.issuedAt].map(Date.parse);
  assert(clocks.every((t,i)=>t<cutoff && (!i || clocks[i-1]<=t)));
  assert(Date.parse(local.lineupKnownAt)<=Date.parse(local.lineupRecordedAt));
  const players=local.teams.flatMap(t=>t.lineup);
  for(const field of ['playerId','accountId']) assert.equal(new Set(players.map(p=>p[field])).size,10);
  assert.equal(new Set(first.map(p=>p.account_id)).size,10);
  assert.deepEqual(ordered(local.teams.map(t=>t.providerTeamId)),ordered(nativeByProvider.keys()));
  const matched=local.teams.map(team=>{
    assert.equal(team.lineup.length,5);
    const radiant=team.providerTeamId===listing.firstRadiant;
    const actual=first.filter(p=>(p.player_slot<5)===radiant).map(p=>p.account_id);
    for(const p of team.lineup){
      const links=local.links.filter(l=>l.playerId===p.playerId || l.accountId===p.accountId);
      assert.equal(links.length,1);
      const [link]=links;
      assert.equal(link.status,'verified'); assert.equal(link.playerId,p.playerId); assert.equal(link.accountId,p.accountId);
      assert([link.knownAt,link.fetchedAt].every(t=>Date.parse(t)<Date.parse(local.lineupRecordedAt)));
    }
    return {team:team.providerTeamId,matchedAccounts:team.lineup.filter(p=>actual.includes(p.accountId)).length};
  });
  return {firstStart:new Date(start).toISOString(),matched,selectedScope:'first_map_manual_lineup',
    independentSeries:0,issuedBo3Forecasts:0};
}

async function capture() {
  const load = async name => {
    const path='.tools/essence-1793320-'+name;
    const receipt=JSON.parse(await readFile(path+'.json'));
    const raw=await readFile(path+'.raw');
    assert.equal(sha(raw),receipt.sha256);
    return {raw,receipt};
  };
  const valve=await load('valve'), od=await load('opendota');
  const {rows}=valveMembershipSource(valve.raw,{...valve.receipt,file:'valve.raw'},'valve.raw');
  const nodes=rows.filter(r=>r.providerSeriesId==='1167468');
  assert.equal(nodes.length,1);
  const body=JSON.parse(od.raw);
  assert.equal(body.err,null); assert(body.rows.length<40);
  const db=createDatabase(process.env.DATABASE_URL);
  try{
    const input={local:await localEvidence(db),listing:card,
      valve:{receipt:valve.receipt,node:nodes[0],seriesInfo:JSON.parse(valve.raw).series_infos.find(s=>s.series_id===1167468)},
      openDota:{receipt:od.receipt,returnedMapIds:[...new Set(body.rows.map(p=>p.match_id))]},
      first:body.rows.filter(p=>p.match_id===card.mapIds[0])};
    const result=audit(input);
    await writeFile(report,JSON.stringify({format:'essence-development-prematch-v1',input,result},null,2)+'\n',{flag:'wx'});
  }finally{await db.destroy();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.includes('--capture')) await capture();
  else{
    const bytes=await readFile(report);
    assert.equal(sha(bytes),'c44156ce297aaf6a76fbb9f4f64f07464eba7a286cac8e055571fbfe0955b7a7');
    const {input,result}=JSON.parse(bytes);
    if(process.argv.includes('--verify-db')){
      const db=createDatabase(process.env.DATABASE_URL);
      try{assert.deepEqual(await localEvidence(db),input.local);}finally{await db.destroy();}
    }
    assert.deepEqual(audit(input),result);
    console.log(JSON.stringify(result));
  }
}
