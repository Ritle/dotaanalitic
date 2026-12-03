import assert from 'node:assert/strict';
import test from 'node:test';
import {combineEntityCatalogues,inspectEntityCatalogue} from '../../tools/research/shared-entity-catalogue.mjs';

const now='2026-12-03T11:00:00.000Z';
const source=(origin,data)=>({origin,observedAt:now,capturedAt:null,archiveInventorySha256:null,identityRevision:'1',
  teams:[],players:[],teamLinks:[],playerLinks:[],...data});
const team=(provider,teamId,name)=>({provider,teamId,name,tag:null,fetchedAt:null,recordedAt:now,sourceSha256:null});
const player=(accountId,nickname,identityStatus='verified')=>({accountId,nickname,identityStatus,evidence:[],
  aliases:[],steam64:null,fetchedAt:null,recordedAt:now});

test('joins catalogue entries by provider ID or Steam32 and retains both versions of a label',()=>{
  const pc1=source('pc1',{teams:[team('opendota','123','Old'),team('pandascore','123','Panda')],
    players:[player('111','Same nickname'),player('222','Same nickname')],
    teamLinks:[{pandaTeamId:'123',openDotaTeamId:'123',recordedAt:now}],
    playerLinks:[{primarySteam32:'111',additionalSteam32:'222',recordedAt:now}]});
  const pc2=source('pc2',{teams:[team('opendota','123','New')],players:[player('111','Updated nickname'),player('333','New')]});
  const catalogue=combineEntityCatalogues([pc2,pc1]);
  assert.deepEqual(catalogue.teams.map(t=>[t.provider,t.teamId,t.observations.map(o=>o.name)]),
    [['opendota','123',['Old','New']],['pandascore','123',['Panda']]]);
  assert.deepEqual(catalogue.players.map(p=>[p.accountId,p.observations.map(o=>o.nickname)]),
    [['111',['Same nickname','Updated nickname']],['222',['Same nickname']],['333',['New']]]);
  assert.deepEqual(inspectEntityCatalogue(catalogue),{teams:2,openDotaTeams:1,pandaScoreTeams:1,players:3,
    verifiedPlayers:3,teamLinks:1,playerLinks:1,observations:[{origin:'pc1',teams:2,players:2},{origin:'pc2',teams:1,players:2}]});
});

test('reports conflicting evidence without promoting it and rejects a link to an unmapped account',()=>{
  const pc1=source('pc1',{players:[player('111','Player')]});
  const pc2=source('pc2',{players:[player('111','Player','conflict'),player('222','Unverified','unknown')]});
  const catalogue=combineEntityCatalogues([pc1,pc2]);
  assert.equal(inspectEntityCatalogue(catalogue).verifiedPlayers,0);
  assert.equal(catalogue.players[0].observations[1].identityStatus,'conflict');
  catalogue.playerLinks.push({origin:'pc1',primarySteam32:'111',additionalSteam32:'333',recordedAt:now});
  assert.throws(()=>inspectEntityCatalogue(catalogue),/unmapped player link/);
});
