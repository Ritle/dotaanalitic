import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {checkCanonicalMaps} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import teams from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import schedule from '../../docs/evidence/dl30-playoff-bo3-upcoming-20261208.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {hasBothFives} from './dl30-first-map-lineups.mjs';

export const study='11f9c1efd6ce0b633d32fae1d855ef2a71b039c6a46ec7a1ae1da82a43e9097c';
const same=(a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);
const id=v=>typeof v==='string' && /^[1-9]\d*$/.test(v);

function micros(value){
  const m=typeof value==='string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  assert(m && Number.isFinite(Date.parse(m[1]+m[3])),'expected source timestamp to microsecond precision');
  return BigInt(Date.parse(m[1]+m[3]))*1000n+BigInt((m[2]??'').padEnd(6,'0'));
}

export function beforeScheduledStart(slot,receipt){
  const initial=schedule.rows.find(row=>row.id===slot);
  return [initial.scheduledAt,receipt.data.scheduledAt].every(t=>micros(receipt.storedAt)<micros(t));
}

function committedFive(slot,receipt,snapshot,owners){
  const record=receipt.data;
  assert(record.format==='dl30-playoff-bo3-commitment-v1' && record.study===study && record.slot===slot);
  assert.equal(createHash('sha256').update(snapshot).digest('hex'),record.privateSha256,'snapshot digest mismatch');
  const frozen=JSON.parse(snapshot);
  assert(frozen.format==='private-dl30-playoff-bo3-v1' && frozen.study===study && frozen.slot===slot &&
    frozen.current.id===slot && frozen.current.format===3 && frozen.current.scheduledAt===record.scheduledAt &&
    frozen.source===record.providerSha256 && BigInt(frozen.cutoffAtUs)===micros(record.observedAt));
  assert(same(frozen.current.teams.map(t=>String(t.id)),record.teamIds) && new Set(record.teamIds).size===2);
  assert(/\.\d{6}Z$/.test(receipt.storedAt),'registry stored_at must retain six digits');
  assert(hasBothFives(frozen.features.map(five=>five.map(p=>p.accountId))));
  const rows=frozen.features.flat();
  assert(rows.every(p=>id(p.playerId)&&owners.get(p.accountId)===p.playerId) && new Set(rows.map(p=>p.playerId)).size===10);
  return frozen.features.map(five=>five.map(p=>p.playerId).sort());
}

// Use the actual slot and verified provider-to-native team binding on each map.
function mapFive(map,teamIds,owners){
  const native=teamIds.map(t=>teams.teams[t]);
  if(!native.every(id)||native[0]===native[1]||!native.includes(map.radiantTeamId)||
    !native.includes(map.direTeamId)||map.radiantTeamId===map.direTeamId||!Array.isArray(map.lineup)||map.lineup.length!==10)return null;
  const slots=new Map();
  for(const entry of map.lineup){
    if(!Array.isArray(entry)||entry.length!==2||slots.has(entry[0]))return null;
    slots.set(entry[0],entry[1]);
  }
  const accounts=native.map(team=>[0,1,2,3,4].map(pos=>slots.get(pos+(team===map.radiantTeamId?0:128))));
  if(!hasBothFives(accounts))return null;
  const fives=accounts.map(side=>side.map(account=>owners.get(account)).sort());
  return fives.flat().every(id)&&new Set(fives.flat()).size===10?fives:null;
}
const matches=(actual,expected)=>actual.every((five,i)=>same(five,expected[i]));

// Pure offline adjudication. The caller supplies verified fixture/series bindings, canonical
// pro-map rows and the exact database witness timestamp. No data fetching or metric updates.
export function reconcilePlayoffSlot({slot,receipt,snapshot,owners,match,fetchedAt,canonical}){
  assert(policy.slots.includes(slot),'outside registered BO3 slots');
  const base={slot,hasForecast:Boolean(receipt)};
  const state=(status,reason)=>({...base,status,reason});
  if(!receipt)return state('no_forecast','NO_PRESTART_COMMITMENT');
  const expected=committedFive(slot,receipt,snapshot,owners),r=receipt.data;
  if(micros(receipt.storedAt)<micros(r.observedAt))return state('clock_conflict','WITNESS_BEFORE_INPUT');
  if(!match)return state('pending','MEETING_MISSING');
  if(String(match.id)!==slot||String(match.serie_id)!==policy.edition||String(match.tournament_id)!==policy.stage||
    String(match.league_id)!=='4125'||match.videogame?.slug!=='dota-2')return state('fixture_changed','MEETING_SCOPE_CHANGED');
  if(match.number_of_games!==3)return state('format_changed','BO3_REQUIRED');
  if(match.status==='canceled')return state('cancelled','MEETING_CANCELLED');
  if(match.status!=='finished')return state('pending','MEETING_NOT_FINISHED');
  const [teamA,teamB]=r.teamIds;
  if(match.forfeit===true || match.game_advantage!=null || (Array.isArray(match.games)&&match.games.some(g=>g?.forfeit===true)))
    return state('technical','FORFEIT_OR_ADVANTAGE');
  const provider=checkPandaSeriesResult(match,{id:slot,teamA,teamB},fetchedAt);
  if(provider.status!=='verified_provider_result')return state('provider_unverified',provider.reason);

  if(canonical?.meetingId!==slot || !id(canonical.seriesId) || !Array.isArray(canonical.teamIds) ||
    !same(canonical.teamIds,r.teamIds) || !Array.isArray(canonical.maps) ||
    canonical.maps.some(m=>m.isPro!==true || !id(m.id) || !id(m.receipt_id)))
    return state('canonical_unverified','CANONICAL_BINDING_OR_PROOF_MISSING');
  const games=provider.providerGameIds.map(gameId=>{
    const g=match.games.find(item=>String(item.id)===gameId);
    return {id:gameId,winnerA:String(g.winner.id)===teamA,begin:g.begin_at,end:g.end_at};
  });
  const maps=canonical.maps.toSorted((a,b)=>a.position-b.position);
  const proof=checkCanonicalMaps(games,maps.map(m=>({...m,began:new Date(m.began),ended:new Date(m.ended)})));
  if(proof.state!=='verified')return state('canonical_unverified',proof.reason);
  for(const [i,m] of maps.entries()){
    if(micros(m.began)>=micros(m.ended) || micros(m.began)>=micros(games[i].end) || micros(m.ended)<=micros(games[i].begin) ||
      (i>0 && micros(maps[i-1].ended)>micros(m.began)))return state('canonical_unverified','SERIES_MAP_TIME_CONFLICT');
  }
  const firstMapAt=micros(maps[0].began)<micros(games[0].begin)?maps[0].began:games[0].begin;
  const issued=micros(receipt.storedAt);
  if(!beforeScheduledStart(slot,receipt)||issued>=micros(firstMapAt))
    return {...state('late','NOT_STRICTLY_BEFORE_START'),firstMapAt};

  const opening=mapFive(maps[0],r.teamIds,owners);
  if(!opening)return state('lineup_unverified','OPENING_IDENTITIES_UNVERIFIED');
  if(!matches(opening,expected))return {...state('opening_mismatch','OPENING_LINEUP_CHANGED'),opening:'changed'};
  const later=maps.slice(1).map(m=>mapFive(m,r.teamIds,owners));
  const laterLineup=later.some(f=>f && !matches(f,opening))?'changed':later.includes(null)?'unknown':'unchanged';
  return {...base,status:'eligible',firstMapAt,opening:'matched',laterLineup,verifiedMaps:proof.maps.length,
    teamAWon:provider.teamAWon,seriesId:canonical.seriesId,mapIds:proof.maps.map(m=>m.matchId)};
}
