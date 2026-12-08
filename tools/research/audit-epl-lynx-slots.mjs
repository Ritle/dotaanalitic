import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {parseSource} from '../../packages/ingestion/dist/index.js';
import {pinned} from './research-inputs.mjs';

const mapId='9128092724',fixture='1859678',series='1177237',league='19944';
const inputs={
  valve:'d28c6e28000446e1db5408f68d83f44c64494651813f6dedc17a03f52e1c1b3b',
  opendota:'cc06cd9d07b5e9b6b96fd4d231d0f5c801f4fb105927989732ff460ab61696b3',
  rosters:'e439da64c764da018f0802a90d782cf210561b80850abfcf07bdf5cac9fb51f0',
  local:'5adb2c20db65aace7315a6ade4f8e63fab49ff4110ad8fb71d67c5dc1f744510',
};
const label=s=>s?.trim().toLowerCase();
function one(rows){assert.equal(rows.length,1,'expected one record');return rows[0];}

export function compareSlots(valve,opendota){
  const rows=[];
  assert.equal(valve.length,10,'Valve slot count');
  assert.equal(opendota.length,10,'OpenDota slot count');
  for(const slot of [0,1,2,3,4,128,129,130,131,132]){
    const native=one(valve.filter(p=>p.playerSlot===slot));
    const other=one(opendota.filter(p=>p.player_slot===slot));
    assert.match(native.accountId,/^[1-9]\d*$/);
    assert.equal(native.accountId,other.account_id,'account conflict at slot '+slot);
    rows.push({slot,account:native.accountId});
  }
  assert.equal(new Set(rows.map(r=>r.account)).size,10,'account repeated across slots');
  return rows;
}

// A label can suggest a catalogue review. Only an existing verified account link counts as matched.
export function compareRoster(roster,slots,mapSlots){
  const registered=roster.players;
  const accounts=new Set(mapSlots.map(p=>p.account));
  const rows=slots.map(p=>{
    const linked=registered.filter(player=>player.linkedAccount===p.account);
    assert(linked.length<=1,'competing roster links');
    const candidates=registered.filter(player=>player.unlinked && [p.localName,p.openDotaName,p.valveName]
      .some(name=>name && label(name)===label(player.name)));
    return {...p,linkedPlayer:linked[0]?.name??null,
      nameCandidates:linked.length?[]:candidates.map(player=>({name:player.name,pandaId:player.providerPlayerId}))};
  });
  return {team:roster.name,pandaTeam:roster.providerTeamId,registered:registered.length,
    linkedAndPlayed:rows.filter(r=>r.linkedPlayer).length,slots:rows,
    linkedButAbsent:registered.filter(p=>p.linkedAccount && !accounts.has(p.linkedAccount)),
    withoutAccountLink:registered.filter(p=>!p.linkedAccount).map(p=>({pandaId:p.providerPlayerId,name:p.name}))};
}

async function replay(dir){
  const read=k=>pinned(join(dir,'epl-lynx-'+k+'-'+inputs[k]+'.json'),inputs[k]);
  const [v,o,r,local,baseline]=await Promise.all([read('valve'),read('opendota'),read('rosters'),read('local'),
    pinned(new URL('../../docs/evidence/bo3-stage-source-audit-20261208.json',import.meta.url),
      'f7386ac2a71acb1c1d2dbb8286128542890ada4d06b379afb65c6ca3274188c2')]);
  const stage=one(baseline.stages.filter(s=>s.stage==='22590')).evidence;
  const prior=one(stage.retrospectiveMapIdentityCheck.proof.filter(p=>p.fixture===fixture && p.map===mapId));
  assert.equal(r.source.endpoint,'/tournaments/22590/rosters');
  assert.equal(r.source.payloadSha256,stage.rosterCoverage.rosterSource.payloadSha256);
  const bytes=Buffer.from(v.body,'base64');
  const native=verifyValveMapParticipants({bytes,encoding:v.encoding,fetchedAt:v.source.fetchedAt,sourceUrl:v.source.url},league,mapId);
  assert.equal(native.payloadSha256,v.source.payloadSha256);
  assert.equal(native.payloadSha256,prior.valveSource.payloadSha256);
  const raw=JSON.parse(v.encoding==='gzip'?gunzipSync(bytes,{maxOutputLength:4*1024*1024}):bytes);
  const {match,issues}=parseSource({source:o.source,rawBody:o.body},mapId);
  assert.deepEqual(issues,[]);
  assert.deepEqual([match.leagueid,match.series_id,match.series_type,raw.tourney.series_game,raw.tourney.series_type],[league,series,1,0,1]);
  assert.deepEqual([native.radiantTeamId,native.direTeamId],prior.nativeTeams);
  assert.deepEqual([match.radiant_team_id,match.dire_team_id],prior.nativeTeams);
  assert.equal(new Date(match.start_time*1000).toISOString(),native.startedAt);
  assert.equal(match.duration,raw.duration);
  assert(match.duration>0 && [v.source,o.source].every(s=>(match.start_time+match.duration)*1000<=Date.parse(s.fetchedAt)));
  const odPlayers=JSON.parse(o.body).players;
  const slots=compareSlots(native.players,match.players).map(p=>{
    const card=one(local.players.filter(c=>c.account===p.account));
    assert.equal(card.identity.playerId,card.id);
    assert.equal(card.identity.identityStatus,'verified');
    assert.deepEqual(card.identity.accountIds,[card.account]);
    return {...p,localPlayer:card.id,localName:card.nickname,
      openDotaName:one(odPlayers.filter(row=>row.player_slot===p.slot)).name||null,
      valveName:one(raw.players.filter(row=>row.player_slot===p.slot)).pro_name||null};
  });
  const teams=['radiant','dire'].map((side,i)=>{
    const team=one(r.rosters.filter(t=>t.name===raw.tourney[side+'_team_name']));
    const players=team.players.map(player=>{
      const link=one(r.local.links.filter(l=>l.panda===player.providerPlayerId));
      const verified=link.rows.length===1 && link.identities.length===1 && link.identities[0].status==='verified' &&
        link.rows[0].playerId===link.identities[0].playerId && link.identities[0].accounts.length===1 &&
        link.rows[0].accountId===link.identities[0].accounts[0];
      return {...player,linkedAccount:verified?link.rows[0].accountId:null,unlinked:link.rows.length===0};
    });
    const compared=compareRoster({...team,players},slots.filter(p=>(p.slot<128)===(i===0)),slots);
    const previous=one(prior.teams.filter(t=>t.team===team.providerTeamId));
    assert.equal(compared.linkedAndPlayed,previous[side+'Matches'],'archived account count changed');
    return {side,nativeTeam:prior.nativeTeams[i],...compared};
  });
  return {format:'epl-opening-account-audit-v1',scope:'retrospective_map_participation',stage:'22590',fixture,series,mapId,
    startedAt:native.startedAt,sourceAccountsAgreed:slots.length,localCardsVerified:slots.length,
    teams,inputs,sources:{valve:v.source,opendota:o.source,pandascore:r.source,
      catalogueObservedAt:r.local.observedAt,accountCardsObservedAt:local.observedAt}};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  assert.equal(process.argv.length,3,'Expected archive directory');
  console.log(JSON.stringify(await replay(process.argv[2]),null,2));
}
