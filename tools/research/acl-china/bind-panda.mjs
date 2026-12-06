import assert from 'node:assert/strict';
import {MatchContextRepository,sql} from '../../../packages/db/dist/index.js';

// Membership of these two maps was reviewed separately from the OpenDota series.
export async function bindPandaMeeting(tx,evidence,evidenceSha256){
  const ids=evidence.maps.map(row=>row.matchId);
  assert.deepEqual(ids,['8794511950','8794593044']);
  const fetchedAt=evidence.valveReplay.observedAt;
  const {rows:maps}=await sql`SELECT m.id::text,m.series_id,m.map_number,m.league_id::text,m.started_at,m.duration_seconds,
    m.radiant_win,m.is_pro,m.ingest_state,r.opendota_team_id::text radiant_external,d.opendota_team_id::text dire_external
    FROM matches m LEFT JOIN teams r ON r.id=m.radiant_team_id LEFT JOIN teams d ON d.id=m.dire_team_id
    WHERE m.id::text=ANY(${ids}::text[]) ORDER BY m.id FOR UPDATE OF m`.execute(tx);
  assert.deepEqual(maps.map(m=>m.id),ids);
  assert(maps.every(m=>m.is_pro&&m.ingest_state==='accepted'));
  assert.equal(maps[0].league_id,maps[1].league_id);
  assert.deepEqual(maps.map(m=>[m.radiant_external,m.dire_external,m.duration_seconds,m.radiant_win]),
    [['9894442','9351740',4387,false],['9351740',null,2500,true]]);
  const {rows:[league]}=await sql`SELECT opendota_league_id::text AS id FROM leagues WHERE id=${maps[0].league_id}`.execute(tx);
  assert.equal(league.id,'19575');
  const {rows:teams}=await sql`SELECT id::text,opendota_team_id::text AS native FROM teams
    WHERE opendota_team_id IN (9351740,9894442)`.execute(tx);
  assert.equal(teams.length,2);
  const winner=teams.find(t=>t.native==='9351740'),opponent=teams.find(t=>t.native==='9894442');
  const {rows:series}=await sql`SELECT id,league_id::text,team_a_id::text,team_b_id::text,best_of,notes FROM series
    WHERE provider='pandascore' AND provider_series_id=${evidence.pandaScoreMeetingId} FOR UPDATE`.execute(tx);
  assert(series.length<=1);
  const notes='reviewed-pandascore-membership:sha256:'+evidenceSha256;
  let item=series[0];
  const expected=[maps[0].league_id,winner.id,opponent.id,3,notes];
  if(item)assert.deepEqual([item.league_id,item.team_a_id,item.team_b_id,item.best_of,item.notes],expected);
  else [item]=(await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of,status,notes)
    VALUES (${maps[0].league_id},${winner.id},${opponent.id},'pandascore',${evidence.pandaScoreMeetingId},3,NULL,${notes}) RETURNING id`.execute(tx)).rows;

  const {rows:attached}=await sql`SELECT id::text FROM matches WHERE series_id=${item.id} ORDER BY id`.execute(tx);
  assert(attached.every(r=>ids.includes(r.id)),'unexpected attached map');
  const context=new MatchContextRepository(tx);

  for(const [index,map] of maps.entries()){
    const row=evidence.maps[index];
    assert(map.series_id===null||map.series_id===item.id,'another canonical series already linked');
    assert(map.map_number===null||map.map_number===row.mapNumber,'another map number is already recorded');
    const {rows:conflict}=await sql`SELECT id FROM match_field_observations WHERE match_id=${map.id}
      AND field_name IN ('context.series_id','context.map_number')
      AND (review_state='conflict' OR (review_state='accepted' AND value IS DISTINCT FROM
        (CASE field_name WHEN 'context.series_id' THEN to_jsonb(${item.id}::text) ELSE to_jsonb(${row.mapNumber}::int) END))) LIMIT 1`.execute(tx);
    assert.equal(conflict.length,0,'conflicting context evidence');
    if(map.series_id===null||map.map_number===null){
      await sql`UPDATE matches SET series_id=${item.id},map_number=${row.mapNumber} WHERE id=${map.id}`.execute(tx);
    }
    const base={matchId:map.id,eventAt:null,knownAt:null,fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',
      provider:'pandascore',evidenceRef:'sha256:'+evidenceSha256,adapterVersion:'reviewed-pandascore-membership-v1',reviewState:'accepted'};
    await context.append({...base,providerRecordId:evidence.pandaScoreMeetingId,fact:{field:'series_id',value:item.id}});
    await context.append({...base,providerRecordId:row.pandaScoreGameId,fact:{field:'map_number',value:row.mapNumber}});
  }
  const {rows:all}=await sql`SELECT id::text,map_number FROM matches WHERE series_id=${item.id} ORDER BY map_number`.execute(tx);
  assert.deepEqual(all,evidence.maps.map(r=>({id:r.matchId,map_number:r.mapNumber})));
}
