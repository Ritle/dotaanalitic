import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';

const inputs = {
  's3-09-pc2-2024-calendar-panda-r1.json':'682832269c2b0e4cf1aff8c357960ff5377a7f8aea4473011eb8f65b68f0e7cd',
  's3-09-pc2-2024-calendar-r1.json':'529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa',
  'panel503-s3-09-liquipedia-tier-list-crosscheck.json':'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d'
};
const pins = {pairs:'ad5e3dd07777d88e43dc11c4cb5181ed7bea96dd63be6f6e8b68b9d11ca349c0',
  valve:'562937fa2327f74560745039825186a884efba202a885993a4b22281bec66428'};
const pairKey = ids => ids.toSorted().join(',');

// A participant present in two different native pairs must be their common team.
// In a single witnessed pair the second ID follows only if the opponent is already bound.
export function bindParticipants(anchors) {
  const choices = new Map(), witnesses = new Map();
  for (const {meetingId,teams,nativeTeams} of anchors) {
    for (const pair of [teams,nativeTeams]) assert(pair.length===2 && new Set(pair).size===2 &&
      pair.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id)),'Invalid team pair');
    for (const id of teams) {
      const options = (choices.get(id) ?? nativeTeams).filter(n=>nativeTeams.includes(n));
      assert(options.length,'Conflicting native pairs');
      choices.set(id,options);
      if (!witnesses.has(id)) witnesses.set(id,[]);
      witnesses.get(id).push(meetingId);
    }
  }
  const resolved = new Map([...choices].filter(([,ids])=>ids.length===1).map(([id,[native]])=>[id,native]));
  for (const {teams,nativeTeams} of anchors) {
    for (const [id,other] of [teams,teams.toReversed()]) {
      if (!resolved.has(other)) continue;
      const remaining = nativeTeams.filter(n=>n!==resolved.get(other));
      assert(remaining.length===1 && choices.get(id).includes(remaining[0]),'Opponent conflicts with native pair');
      if (resolved.has(id)) assert.equal(resolved.get(id),remaining[0]);
      resolved.set(id,remaining[0]);
    }
  }
  assert.equal(choices.size,resolved.size,'Unresolved provider team');
  assert.equal(new Set(resolved.values()).size,resolved.size,'Two provider teams claim one native team');
  return {resolved,witnesses};
}

async function review(evidence) {
  const [panda,calendar,history,ledger] = await Promise.all(Object.entries(inputs)
    .map(([file,digest])=>pinned('.tools/'+file,digest)));
  const edition='7363', leagueId='16483';
  const old=calendar.editions.find(e=>e.edition===edition && e.leagueId===leagueId);
  const maps=history.metadata.rows.filter(r=>String(r.leagueid)===leagueId && r.series_type===1);
  const stages=panda.catalogue.rows.find(r=>String(r.id)===edition).stages;
  const schedule=panda.meetings[edition];
  const review = reconcileEdition({old,maps,schedule,stages,inventory:ledger.inventory,...evidence});
  return {format:'bo3-elite24-reconciliation-v1',leagueId,edition,inputs,pins,evidence,
    registryVerifiedAt:'2026-12-07T22:25:38.303Z',registryRevisionCount:ledger.revisions.length,
    ...review,independentlyAdmitted:0,registrationPerformed:false};
}

export function reconcileEdition({old,maps,schedule,stages,inventory,pairs,valve}) {
  const {edition,leagueId}=old;
  const groupMaps=Map.groupBy(maps,m=>m.series_id);
  const nativeTeams=new Map(), nativeIds=new Set(), series=new Map(valve.series.map(s=>[s.id,s]));
  assert.deepEqual(pairs.native.rows.map(t=>t.match_id).sort(),maps.map(m=>m.match_id).sort());
  for (const t of pairs.native.rows) {
    assert(!nativeIds.has(t.match_id)); nativeIds.add(t.match_id);
    const native=[t.radiant_team_id,t.dire_team_id].sort();
    assert.deepEqual(native,series.get(t.series_id).teams);
    assert(series.get(t.series_id).maps.includes(t.match_id));
    nativeTeams.set(t.series_id,native);
  }
  assert.deepEqual([...groupMaps.keys()].sort(),valve.nodes.map(n=>n.seriesId).sort());
  assert.deepEqual([...groupMaps.keys()].sort(),valve.series.map(s=>s.id).sort());
  for (const node of valve.nodes) {
    assert(node.started && node.completed && node.type===2);
    const ids=groupMaps.get(node.seriesId).map(m=>m.match_id).sort();
    assert.deepEqual(ids,series.get(node.seriesId).maps.toSorted());
    assert.deepEqual(ids,node.maps.toSorted());
  }
  const source={leagueId,edition,meetings:schedule,stages:{total:stages.length,rows:stages}};
  const recalculated=reviewEdition(source,{leagueId,edition,stages:stages.map(s=>s.id)},maps,
    {leagueId,candidateSeriesIds:[]},inventory);
  assert.deepEqual(recalculated.meetings,old.meetings,'Time-window review disagrees with frozen calendar');
  const rows=recalculated.meetings;
  const fixtures=new Map(pairs.panda.fixtures.map(f=>[f.meetingId,f]));
  assert.deepEqual(pairs.panda.fixtures.map(f=>f.meetingId).sort(),rows.map(m=>m.meetingId).sort());
  const claims=Map.groupBy(rows.flatMap(r=>r.candidates),id=>id);
  const anchors=rows.filter(r=>r.candidates.length===1 && claims.get(r.candidates[0]).length===1).map(r=>({
    meetingId:r.meetingId,teams:fixtures.get(r.meetingId).opponents.map(o=>o.id),nativeTeams:nativeTeams.get(r.candidates[0])
  }));
  const {resolved,witnesses}=bindParticipants(anchors);
  const results=rows.map(r=>{
    const f=fixtures.get(r.meetingId);
    assert.equal(f.stage,r.stage);
    const teamIds=f.opponents.map(o=>resolved.get(o.id));
    assert(teamIds.every(Boolean) && new Set(teamIds).size===2);
    const matches=r.candidates.filter(s=>pairKey(nativeTeams.get(s))===pairKey(teamIds));
    assert.equal(matches.length,1,'Incomplete or ambiguous series binding for '+r.meetingId);
    const [seriesId]=matches;
    const mapIds=groupMaps.get(seriesId).toSorted((a,b)=>Number(a.start_time)-Number(b.start_time)).map(m=>m.match_id);
    const hits=mapIds.filter(id=>inventory.mapIds.includes(id));
    return {meetingId:r.meetingId,stage:r.stage,previousStatus:r.status,intervalCandidates:r.candidates,
      providerTeams:f.opponents.map(o=>o.id),nativeTeams:teamIds,seriesId,mapIds,ledgerMapHits:hits};
  });
  assert.deepEqual(results.map(r=>r.seriesId).sort(),[...groupMaps.keys()].sort(),'Duplicate or unused series');
  return {
    anchors:anchors.map(a=>a.meetingId),teamBindings:[...resolved].map(([providerId,nativeId])=>({
      providerId,nativeId,meetings:witnesses.get(providerId)})),rows:results,
    summary:{played:rows.length,previouslyUnresolved:rows.filter(r=>r.status==='time_unresolved').length,
      mapped:results.length,uniqueMaps:nativeIds.size,exposed:results.filter(r=>r.ledgerMapHits.length).length,
      exposedMaps:results.reduce((n,r)=>n+r.ledgerMapHits.length,0)}};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [output,archive,...rest]=process.argv.slice(2); assert(output && !rest.length);
  const evidence=archive?JSON.parse(await readFile(archive)).evidence:{};
  for(const [name,digest] of Object.entries(pins)) {
    if(!archive)evidence[name]=await pinned('.tools/s3-09-pc2-elite24-'+name+'-r1.json',digest);
    assert.equal(sha(JSON.stringify(evidence[name])+'\n'),digest);
  }
  const result=await review(evidence);
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.summary);
}
