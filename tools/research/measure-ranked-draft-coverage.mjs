import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function measureRankedDraft(pilot,draft) {
  assert.equal(pilot.format,'h2-ranked-blast-pilot-v1');
  assert.equal(draft.tournamentId,pilot.tournamentId);
  const fixture=pilot.fixtures.find(f=>f.fixtureId===draft.fixtureId);
  assert(fixture,'unknown_fixture');
  const cutoff=Date.parse(draft.draftEndedAt);
  assert(Number.isFinite(cutoff) && /^[1-9]\d*$/.test(draft.matchId),'invalid_map_cutoff');
  assert.equal(draft.picks.length,10);
  for(const field of ['heroId','accountId']){
    assert(draft.picks.every(p=>typeof p[field]==='string' && /^[1-9]\d*$/.test(p[field])));
    assert.equal(new Set(draft.picks.map(p=>p[field])).size,10);
  }
  for(const t of fixture.opponents) assert.equal(draft.picks.filter(p=>p.teamId===t.providerTeamId).length,5);
  const slots=draft.picks.map(pick=>{
    const row=pilot.players.find(p=>p.fixtureId===draft.fixtureId && p.teamId===pick.teamId && p.accountId===pick.accountId);
    let status;
    if(!row) status='outside_expected_five';
    else if(!row.observationId || row.stale || !Array.isArray(row.heroes)) status='no_usable_snapshot';
    else if(!(Date.parse(row.recordedAt)<cutoff && Date.parse(row.fetchedAt)<cutoff)) status='snapshot_too_late';
    else {
      const hero=row.heroes.find(h=>h.heroId===pick.heroId);
      if(hero) return {...pick,status:'hero_observed',games:hero.games,wins:hero.wins,lastPlayedAt:hero.lastPlayedAt,
        observationId:row.observationId,sourceStatus:row.status};
      status=row.games===0?'empty_snapshot':'hero_not_observed';
    }
    return {...pick,status,games:null,wins:null,observationId:row?.observationId??null,sourceStatus:row?.status??null};
  });
  return {format:'ranked-draft-coverage-v1',fixtureId:draft.fixtureId,matchId:draft.matchId,draftEndedAt:draft.draftEndedAt,
    observedSlots:slots.filter(p=>p.status==='hero_observed').length,totalSlots:10,slots};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const args=process.argv.slice(2);
  assert.equal(args.length,4,'usage: PILOT.json SHA256 VERIFIED_DRAFT.json SHA256');
  const inputs=[0,2].map(i=>{
    const bytes=readFileSync(args[i]);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),args[i+1]);
    return JSON.parse(bytes);
  });
  console.log(JSON.stringify({...measureRankedDraft(...inputs),pilotSha256:args[1],draftSha256:args[3]},null,2));
}
