import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {editionTeamBindings} from './reconcile-universe4-schedule.mjs';
import {pinned,sha} from './research-inputs.mjs';

const sources = {
  opponents:'dc62b92025493ff77aae59825e627885e2fc6c6af2e49bf8fb31d0fcdc583c1f',
  valve:'c3605605e48be95ae7d7a5e04d653dfbef13c160ec8f7bc6eeb4eff152c54398',
  'valve-details':'c7050381718b702007e921bafaddb5e0e76993426ddf4f8edd5a982b1739fe7d',
  stratz:'9d8e2237f3fba7457020e6a87f596213f4cecec311b79bc5456605d4c8663a09',
  crossleague:'f429478aab54395051f928cc39e8e71b754c5919211679ed7d07278d87822866',
  'panda-games':'8ed732ccc4ac91225d542725b69198167e61a2fd365fb5066edffc42a903b09c'
};
const pair = ids => ids.map(String).sort().join(',');
const label = name => name.trim().toLowerCase();

// Keep every overlapping map with the correct pair. A replay or a fragment cannot be
// chosen merely because it was in the old inventory.
export function matchSlot(game, teamPair, maps) {
  const start = Date.parse(game.beginAt), end = Date.parse(game.endAt);
  assert(game.status==='finished' && game.forfeit===false && start<end);
  return maps.filter(m => teamPair===m.teamPair && m.start<end && m.end>start &&
    (game.nativeId===null || String(game.nativeId)===m.id)).map(m=>m.id).sort();
}

async function reconcile(evidence) {
  const [history,panda,calendar,registry] = await Promise.all([
    pinned('.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'),
    pinned('.tools/s3-09-pc2-2024-calendar-panda-r1.json','682832269c2b0e4cf1aff8c357960ff5377a7f8aea4473011eb8f65b68f0e7cd'),
    pinned('.tools/s3-09-pc2-2024-calendar-r1.json','529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa'),
    pinned('.tools/pc2-panel-503-ledger-r1.json','7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d')
  ]);
  const schedule = panda.meetings['7771'].rows;
  const prior = calendar.editions.find(e=>e.edition==='7771').meetings;
  const meta = history.metadata.rows.filter(r=>String(r.leagueid)==='16901');
  const observations = evidence.opponents;
  assert.deepEqual(observations.native.rows.map(m=>m.match_id).sort(),meta.map(m=>m.match_id).sort());
  assert.deepEqual(observations.panda.meetings.map(m=>m.id).sort(),schedule.map(m=>m.id).sort());
  const teamsByMap = new Map(observations.native.rows.map(r=>[r.match_id,r]));
  const opponents = new Map(observations.panda.meetings.map(r=>[r.id,r]));
  const groups = new Map(), maps = [];
  function addMap(id,series,type,startSeconds,duration,teamIds) {
    const start=Number(startSeconds)*1000, end=start+duration*1000;
    assert(Number.isSafeInteger(start) && start>0 && Number.isSafeInteger(duration) && duration>0);
    assert(teamIds.length===2 && teamIds.every(id=>/^[1-9]\d*$/.test(id)) && new Set(teamIds).size===2);
    maps.push({id,series,type,teamPair:pair(teamIds),start,end});
  }
  for (const m of meta) {
    const t = teamsByMap.get(m.match_id);
    assert.equal(t.series_id,m.series_id);
    const sides = [[t.radiant_team_id,label(t.radiant_name)],[t.dire_team_id,label(t.dire_name)]].sort();
    if (groups.has(m.series_id)) assert.deepEqual(groups.get(m.series_id).sides,sides);
    else groups.set(m.series_id,{sides});
    addMap(m.match_id,m.series_id,m.series_type,m.start_time,m.duration,sides.map(s=>s[0]));
  }
  const fixtures = prior.map(r=>{
    const teams=opponents.get(Number(r.meetingId));
    assert.equal(teams.stage,r.stage);
    return {...r,labels:teams.opponents.map(o=>label(o.name))};
  });
  const {names,witnesses} = editionTeamBindings(fixtures,groups);
  const providerIds=new Map();
  for (const row of opponents.values()) for (const team of row.opponents) {
    const native=names.get(label(team.name)); assert(native);
    if(providerIds.has(team.id)) assert.equal(providerIds.get(team.id),native);
    providerIds.set(team.id,native);
  }
  assert.equal(new Set(providerIds.values()).size,providerIds.size);
  const valve = new Map();
  for(const s of evidence.valve.rows) for (const id of s.maps) {
    assert(!valve.has(id)); valve.set(id,s);
  }
  const types = new Map(evidence.valve.grid.infos.map(s=>[s.seriesId,s.type]));
  for (const m of maps) {
    const s=valve.get(m.id);
    assert.equal(s.seriesId,m.series);assert.equal(pair(s.teams),m.teamPair);
    assert.equal(types.get(s.seriesId),m.type);
  }
  const extra = evidence['valve-details'].pages;
  assert.deepEqual([...valve.keys()].filter(id=>!teamsByMap.has(id)).sort(),Object.keys(extra).sort());
  for(const [id,p] of Object.entries(extra)) {
    assert.equal(String(p.match.match_id),id);assert.equal(p.tourney.league_id,16901);
    const s=valve.get(id), sides=[p.tourney.radiant_team_id,p.tourney.dire_team_id].map(String);
    assert.equal(pair(s.teams),pair(sides));
    addMap(id,s.seriesId,types.get(s.seriesId),p.match.start_time,p.match.duration,sides);
  }
  assert.deepEqual(evidence.stratz.rows.flatMap(s=>s.matches.map(m=>String(m.id))).sort(),[...teamsByMap.keys()].sort());
  const inventory=registry.inventory, knownMaps=new Set(inventory.mapIds);
  const claimed=new Set(), seriesOwner=new Map(), rows=[];
  for(const m of schedule) {
    assert(m.status==='finished' && m.forfeit===false && [3,5].includes(m.format));
    const fixtureTeams=opponents.get(m.id).opponents.map(o=>providerIds.get(o.id));
    const games=m.games.filter(g=>g.status==='finished').sort((a,b)=>a.position-b.position);
    const type=m.format===3?1:2;
    const slots=games.map((g,i)=>{
      assert.equal(g.position,i+1);
      assert(Date.parse(g.beginAt)<Date.parse(m.endAt) && Date.parse(g.endAt)>Date.parse(m.beginAt));
      if(i)assert(Date.parse(games[i-1].endAt)<=Date.parse(g.beginAt));
      const candidates=matchSlot(g,pair(fixtureTeams),maps.filter(r=>r.type===type));
      for (const id of candidates) {
        assert(!claimed.has(id),'Map overlaps multiple slots');claimed.add(id);
        const sid=valve.get(id).seriesId;
        if(seriesOwner.has(sid)) assert.equal(seriesOwner.get(sid),m.id,'Native series spans multiple fixtures');
        seriesOwner.set(sid,m.id);
      }
      return {position:g.position,candidates};
    });
    const exact=slots.filter(s=>s.candidates.length===1).map(s=>s.candidates[0]);
    rows.push({meetingId:String(m.id),format:m.format,stage:m.stage,slots,
      seriesIds:[...new Set(slots.flatMap(s=>s.candidates.map(id=>valve.get(id).seriesId)))].sort(),
      directMapHits:exact.filter(id=>knownMaps.has(id)),
      previousStatus:prior.find(r=>r.meetingId===String(m.id))?.status??null});
  }
  assert.deepEqual([...claimed].sort(),[...valve.keys()].sort(),'Unaccounted native map');
  const bo3=rows.filter(m=>m.format===3);
  const full=m=>m.slots.every(s=>s.candidates.length===1);
  const summary={scheduledBo3:bo3.length,nativeBo3Groups:[...types.values()].filter(t=>t===1).length,
    linkedMeetings:bo3.filter(m=>m.seriesIds.length).length,fullyBound:bo3.filter(full).length,
    splitMeetings:bo3.filter(m=>m.seriesIds.length>1).length,exposed:bo3.filter(m=>m.directMapHits.length).length,
    previouslyUnresolved:bo3.filter(m=>m.previousStatus==='time_unresolved').length,
    newlyExposed:bo3.filter(m=>m.previousStatus==='time_unresolved' && m.directMapHits.length).length,
    emptySlots:bo3.flatMap(m=>m.slots).filter(s=>!s.candidates.length).length,
    ambiguousSlots:bo3.flatMap(m=>m.slots).filter(s=>s.candidates.length>1).length};
  return {format:'bo3-snow24-reconciliation-v1',edition:'7771',leagueId:'16901',sources,evidence,
    registrySnapshot:'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d',
    registryVerifiedAt:'2026-12-07T22:18:33.940Z',teamBindings:Object.fromEntries(providerIds),witnesses,
    rows,summary,independentlyAdmitted:0,registrationPerformed:false};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,archive,...rest]=process.argv.slice(2); assert(output && !rest.length);
  const evidence=archive?JSON.parse(await readFile(archive)).evidence:{};
  for(const [name,digest] of Object.entries(sources)) {
    if(!archive)evidence[name]=await pinned('.tools/s3-09-pc2-snow24-'+name+'-r1.json',digest);
    assert.equal(sha(JSON.stringify(evidence[name])+'\n'),digest);
  }
  const result=await reconcile(evidence);
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.summary);
}
