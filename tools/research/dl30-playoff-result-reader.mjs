import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sql} from '../../packages/db/dist/index.js';
import {seriesResultsInSnapshot} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import binding from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {reconcilePlayoffSlot} from './reconcile-dl30-playoff-bo3.mjs';

function confirmedSlots(raw,normalized){
  if(!Array.isArray(raw)||!Array.isArray(normalized)||raw.length!==10||normalized.length!==10)return null;
  const bySlot=new Map(raw.map(p=>[p?.player_slot,String(p?.account_id)]));
  return bySlot.size===10 && normalized.every(([slot,account])=>account===bySlot.get(slot))?normalized:null;
}

export async function readVerifiedMaps(tx,result,teamIds){
  const mapIds=result.maps.map(m=>m.matchId), receiptIds=result.maps.map(m=>m.outcomeReceiptId);
  const {rows}=await sql`SELECT m.id::text, m.map_number AS position,m.is_pro AS "isPro",
    to_char(m.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS began,
    to_char((m.started_at+make_interval(secs=>m.duration_seconds)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ended,
    rt.opendota_team_id::text AS "radiantTeamId",dt.opendota_team_id::text AS "direTeamId",m.radiant_win,
    r.id::text AS receipt_id,r.source_payload->'players' AS players,
    (SELECT jsonb_agg(jsonb_build_array(p.player_slot,p.source_account_id::text) ORDER BY p.player_slot)
      FROM match_players p WHERE p.match_id=m.id) AS slots
    FROM unnest(${mapIds}::bigint[],${receiptIds}::bigint[]) AS proof(map_id,receipt_id)
    JOIN matches m ON m.id=proof.map_id
    JOIN series s ON s.id=m.series_id AND s.provider='opendota' AND s.provider_series_id=${result.seriesId}
    JOIN leagues l ON l.id=m.league_id AND l.opendota_league_id=${binding.league}::bigint
    JOIN teams rt ON rt.id=m.radiant_team_id JOIN teams dt ON dt.id=m.dire_team_id
    JOIN provider_ingest_receipts r ON r.id=proof.receipt_id AND r.canonical_match_id=m.id
    ORDER BY m.map_number`.execute(tx);
  const [a,b]=teamIds.map(id=>binding.teams[id]);
  if(!a||!b||rows.length!==mapIds.length || rows.some((r,i)=>r.id!==mapIds[i]||r.position!==i+1||
    r.isPro!==true || typeof r.radiant_win!=='boolean' ||
    !((r.radiantTeamId===a&&r.direTeamId===b)||(r.radiantTeamId===b&&r.direTeamId===a))))return null;
  return rows.map(({players,slots,radiant_win,...m})=>({...m,first_id:mapIds[0],number_verified:true,
    winner_a:m.radiantTeamId===a?radiant_win:!radiant_win,lineup:confirmedSlots(players,slots)}));
}

// The same repeatable-read transaction covers the review, outcome receipts and participant rows.
export async function reviewPlayoffInSnapshot(tx,owner,inputs,h2Slots=new Set()){
  const teamsBySlot=new Map(inputs.filter(i=>i.receipt).map(i=>[i.slot,i.receipt.data.teamIds]));
  const absent=inputs.filter(i=>!i.receipt).map(i=>i.slot);
  // For coverage only: the reported opponents can orient the verified result of a missed fixture.
  // They never supply a lineup or a forecast.
  if(absent.length){
    const {rows}=await sql`SELECT DISTINCT ON(provider_match_id) provider_match_id::text AS slot,observation_text,observation_sha256
      FROM journal_provider_result_receipts WHERE provider_match_id=ANY(${absent}::bigint[]) ORDER BY provider_match_id,id DESC`.execute(tx);
    for(const row of rows){
      let pair=[];
      if(createHash('sha256').update(row.observation_text).digest('hex')===row.observation_sha256){
        try{
          const opponents=JSON.parse(row.observation_text)?.data?.opponents;
          if(Array.isArray(opponents))pair=opponents.map(o=>String(o?.opponent?.id));
        }catch(e){if(!(e instanceof SyntaxError))throw e;}
      }
      teamsBySlot.set(row.slot,pair.length===2 && pair.every(id=>/^[1-9]\d*$/.test(id)) && pair[0]!==pair[1]?pair:[]);
    }
  }
  const meetings=[...teamsBySlot].map(([slot,ids])=>({providerMatchId:slot,leagueId:'4125',editionId:policy.edition,
    tournamentId:policy.stage,teamA:{providerTeamId:ids[0]},teamB:{providerTeamId:ids[1]}}));
  const proofs=await seriesResultsInSnapshot(tx,owner,meetings);
  const used=new Map(),conflicts=new Set(),results=[];
  for(const input of inputs){
    const {slot,receipt}=input, proof=proofs.get(slot),teamIds=teamsBySlot.get(slot);
    const base=reconcilePlayoffSlot({...input,match:null});
    if(!proof){results.push({...base,outcomeStatus:'missing_receipt'});continue;}
    const provenance={providerReceiptId:proof.receiptId,providerSha256:proof.sourceSha256};
    if(proof.state==='invalid_receipt'){
      results.push({...base,status:receipt?'provider_unverified':'no_forecast',reason:'INVALID_PROVIDER_RECEIPT',
        outcomeStatus:'invalid_receipt',providerReceiptId:proof.receiptId});continue;
    }
    const {rows:[row]}=await sql`SELECT observation_text FROM journal_provider_result_receipts
      WHERE id=${proof.receiptId}::bigint AND provider_match_id=${slot}::bigint`.execute(tx);
    const {data:match}=JSON.parse(row.observation_text);
    let canonical=null;
    if(proof.state==='verified'){
      for(const key of ['series:'+proof.seriesId,...proof.maps.map(m=>'map:'+m.matchId)]){
        if(used.has(key)){conflicts.add(used.get(key));conflicts.add(slot);}else used.set(key,slot);
      }
      const maps=await readVerifiedMaps(tx,proof,teamIds);
      if(maps)canonical={meetingId:slot,seriesId:proof.seriesId,teamIds,maps};
    }
    const result=reconcilePlayoffSlot({...input,match,fetchedAt:proof.fetchedAt,canonical});
    // H2 uses verified map membership even when the BO3 forecast was absent or the opening lineup changed.
    if(h2Slots.has(slot) && canonical && proof.state==='verified'){
      const first=match.games.find(game=>String(game.id)===proof.maps[0].providerGameId);
      const firstMapAt=Math.min(Date.parse(canonical.maps[0].began),Date.parse(first?.begin_at));
      if(Number.isFinite(firstMapAt)) result.h2Membership={seriesId:canonical.seriesId,
        firstMapAt:new Date(firstMapAt).toISOString(),
        maps:proof.maps.map(map=>({matchId:map.matchId,receiptId:map.outcomeReceiptId}))};
    }
    if(proof.reason && result.status==='canonical_unverified')result.reason=proof.reason;
    results.push({...result,...provenance,outcomeStatus:proof.state==='verified'&&!canonical?'binding_conflict':proof.state,
      ...(!receipt&&proof.reason?{outcomeReason:proof.reason}:{}),...(proof.state==='verified'?{bindingBasis:proof.bindingBasis,
      mapReceipts:proof.maps.map(m=>m.outcomeReceiptId)}:{})});
  }
  return results.map(r=>conflicts.has(r.slot)?{slot:r.slot,hasForecast:r.hasForecast,status:r.hasForecast?'canonical_unverified':'no_forecast',
    outcomeStatus:'binding_conflict',reason:'BINDING_CONFLICT'}:r);
}

export async function reviewClosedPlayoff(db,inputs,h2Slots=new Set()){
  assert.deepEqual(inputs.map(i=>i.slot),policy.slots);
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows:[clock]}=await sql`SELECT now()>=${policy.captureEndsBefore}::timestamptz AS closed`.execute(tx);
    if(!clock.closed)return {status:'window_open',evaluateAfter:policy.captureEndsBefore,registeredSlots:inputs.length};
    const {rows:owners}=await sql`SELECT id FROM app_users WHERE account_role='owner' AND is_active LIMIT 2`.execute(tx);
    assert.equal(owners.length,1,'expected one active owner in the application database');
    return {status:'reviewed',results:await reviewPlayoffInSnapshot(tx,owners[0].id,inputs,h2Slots)};
  });
}
