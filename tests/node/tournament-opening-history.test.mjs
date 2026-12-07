import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {arlington,completeHistory,dubai,malaysia,openingTargets,riyadh,singapore,stockholm,ti2022,verifyArchivedOpenings} from '../../tools/research/tournament-opening-history.mjs';
import {compareMemberWitnesses} from '../../tools/research/stockholm-legacy-witnesses.mjs';

// Synthetic schedule with a swapped map order and one unbound meeting.
const scope={...singapore,played:2,selected:1};
const edition={editionId:scope.league,played:2,rows:[
  {meetingId:'11',seriesId:'15',mapIds:['21','20'],status:'metadata_candidate'},
  {meetingId:'12',seriesId:null,mapIds:[],status:'membership_pending'}
]};
const panel={historical:[edition]};
const map={series_id:'15',leagueid:12906,series_type:1,start_time:'1600000000',duration:10,
  radiant_team_id:9,dire_team_id:7};
const maps=[{...map,match_id:'20'},{...map,match_id:'21',start_time:'1600000011',radiant_team_id:7,dire_team_id:9}];
const schedule=rows=>({maps:{rows}});

test('Malaysia has nine bound meetings but only three clear of the archived disclosure and placement checks',async()=>{
  const archive=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-2022-review.json',import.meta.url)));
  const edition=archive.editions.find(e=>e.leagueId===malaysia.league);
  assert.equal(edition.finishedBo3,malaysia.played);
  assert.equal(new Set(edition.matches.map(m=>m.seriesId)).size,malaysia.played);
  assert(edition.matches.every(m=>m.status==='schedule_bound'));
  const clear=edition.matches.filter(m=>m.disclosure===null && !m.finalistHold);
  assert.equal(clear.length,malaysia.selected);
  assert.deepEqual(clear.map(m=>m.meetingId).sort(),['645802','645803','645804']);
  const held=edition.matches.filter(m=>m.finalistHold && m.disclosure==='SCOPE_REVIEW');
  assert.deepEqual(held.map(m=>m.meetingId).sort(),['645800','645801']);
  const exposed=edition.matches.filter(m=>['ELIMINATION_BEFORE_KNOWN_FINAL','ONLY_ONE_PARTICIPANT_IN_KNOWN_FINAL'].includes(m.disclosure));
  assert.deepEqual(exposed.map(m=>m.meetingId).sort(),['645805','645806','645807','645808']);
  assert(malaysia.includeUnscreened && malaysia.verifyArchivedSlots && malaysia.omittedLeagues.includes(malaysia.league));
});

test('Riyadh binds the two eligible openings and retains the three previously seen meetings',async()=>{
  const archive=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-2022-review.json',import.meta.url)));
  const edition=archive.editions.find(e=>e.leagueId===riyadh.league);
  assert.equal(edition.finishedBo3,riyadh.played);
  const bound=edition.matches.filter(m=>m.status==='schedule_bound');
  assert.equal(bound.length,riyadh.selected);
  assert.deepEqual(bound.map(m=>[m.meetingId,m.seriesId,m.firstMap]),[
    ['641985','688048','6674445805'],['641987','688378','6675726202']
  ]);
  assert.deepEqual(edition.matches.filter(m=>m.status==='previously_seen').map(m=>m.meetingId).sort(),
    ['641986','641988','641990']);
  assert(riyadh.verifyArchivedSlots && riyadh.includeUnscreened && riyadh.omittedLeagues.includes(riyadh.league));
});

for (const [tournament,exposed,pending] of [
  [arlington,['644767','644776','644780'],['644768','644781']],
  [dubai,['624715','624717'],['624711']]
]) {
  test(tournament.format+' preserves the archived BO3 denominator and both omission reasons',async()=>{
    const archive=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-2022-review.json',import.meta.url)));
    const edition=archive.editions.find(e=>e.leagueId===tournament.league);
    const byStatus=Map.groupBy(edition.matches,m=>m.status);
    assert.equal(edition.finishedBo3,tournament.played);
    assert.equal(new Set(edition.matches.map(m=>m.meetingId)).size,tournament.played);
    assert.equal(byStatus.get('schedule_bound').length,tournament.selected);
    assert.deepEqual(byStatus.get('previously_seen').map(m=>m.meetingId).sort(),exposed);
    assert.deepEqual(byStatus.get('time_unresolved').map(m=>m.meetingId).sort(),pending);
    assert(tournament.includeUnscreened && tournament.verifyArchivedSlots && tournament.omittedLeagues.includes(tournament.league));
  });
}

test('TI 2022 opening evidence binds accounts by slot to the same series, first map and time',()=>{
  const rows=[0,1,2,3,4,128,129,130,131,132].map((player_slot,i)=>({map:'100',player_slot,account_id:String(i+1)}));
  const fixed=[{seriesId:'20',mapId:'100',start:123}];
  const archive={base:{targets:[{leagueId:ti2022.league,series:'20',firstMap:'100',start:'123'}]},
    history:{roster:{rows:rows.map(r=>({...r,match_id:r.map}))}}};
  verifyArchivedOpenings(fixed,rows.toReversed(),archive,ti2022.league);
  assert.throws(()=>verifyArchivedOpenings([{...fixed[0],start:124}],rows,archive,ti2022.league));
  assert.throws(()=>verifyArchivedOpenings(fixed,rows.slice(1),archive,ti2022.league));
  const swapped=rows.map(r=>({...r,player_slot:(r.player_slot+128)%256}));
  assert.throws(()=>verifyArchivedOpenings(fixed,swapped,archive,ti2022.league));
});

test('all reviewed editions through 2022 are excluded from Stockholm history',()=>{
  assert.equal(new Set(stockholm.omittedLeagues).size,16);
  const m={series_type:1,lobby_type:1,tier:'premium',has_result:true,start_time:1650000000,leagueid:7000};
  for(const leagueid of [...singapore.omittedLeagues,'13994','14173','14391','14417','14388','14268']) {
    assert(!completeHistory([m,{...m,leagueid}],stockholm));
  }
  assert(completeHistory([m,m],stockholm));
});

test('archived maps outside the capped search require the same map, series and account',()=>{
  const p={slot:0,account:'11',verifiedMaps:['100','200']};
  const old=['100','101','102','103'].map(match_id=>({match_id,series_id:'7',slots:[{account_id:'11'}]}));
  const now=new Map(old.map(m=>[m.match_id,m]));
  now.set('102',{...old[2],series_id:'8'});
  now.set('103',{...old[3],slots:[{account_id:'12'}]});
  const r=compareMemberWitnesses(p,old,now);
  assert.deepEqual(r.alsoInBoundedVerifiedHistory,['100']);
  assert.deepEqual(r.reverifiedLegacyMapIds,['100','101']);
  assert.equal(r.currentVerifiedCount,2);
});

test('preserves the full edition count and binds the first map before the side swap',()=>{
  assert.deepEqual(openingTargets(panel,schedule(maps),scope),[
    {meetingId:'11',seriesId:'15',mapId:'20',start:1600000000,radiant:'9',dire:'7'}]);
  assert.throws(()=>openingTargets(panel,schedule(maps),{...scope,played:1}));
});

test('rejects a map from another edition, an incomplete list and overlapping siblings',()=>{
  for (const second of [{...maps[1],leagueid:12548},{...maps[1],start_time:'1600000009'},undefined]) {
    assert.throws(()=>openingTargets(panel,schedule([maps[0],second].filter(Boolean)),scope));
  }
});

test('both reviewed calendars are excluded from Singapore history, including a single sibling',()=>{
  const m={series_type:1,lobby_type:1,tier:'professional',has_result:true,start_time:1600000000,leagueid:888};
  assert(completeHistory([m,m],singapore));
  for (const id of [11517,12245,12436,12548,12906,12964,13228,13404,13503,13256]) {
    assert(!completeHistory([m,{...m,leagueid:id}],singapore));
  }
});
