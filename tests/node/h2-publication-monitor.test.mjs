import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {pollPublications,publicationStatus,replayPublications} from '../../tools/research/h2-publication-monitor.mjs';
import {runMonitor} from '../../tools/research/h2-vps/monitor.mjs';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';

const hour=3600000;
const fissure='fissure-2027-january', dl='dreamleague-31';
const stage=(isDl=false)=>({id:isDl?123:111,league:{id:isDl?4125:88,name:isDl?'DreamLeague Season 31':'FISSURE'},
  serie:{id:isDl?22:11},begin_at:isDl?'2027-01-20T08:00:00Z':'2027-01-09T08:00:00Z',name:'Group'});
const match=(teams=[],isDl=false)=>({id:isDl?301:201,league_id:isDl?4125:88,serie_id:isDl?22:11,
  tournament_id:isDl?123:111,number_of_games:3,status:'not_started',videogame:{slug:'dota-2'},
  scheduled_at:isDl?'2027-01-20T09:00:00Z':'2027-01-09T09:00:00Z',
  opponents:teams.map(id=>({type:'Team',opponent:{id}}))});

async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'h2-monitor-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=join(root,'state');
  const f={directory,now:Date.parse('2026-12-20T00:00:00Z'),calls:[],stages:[[],[]],matches:[[],[]],
    cards:[],route:'generic_redirect',catalogues:0};
  const iso=()=>new Date(f.now).toISOString();
  for(const [key,doc] of Object.entries(organizerScheduleFixture().documents)){
    const review={...doc.review,observedAt:iso(),editionId:null,publication:'dates_only',fixtures:[],tier1Reviewed:false};
    await writeFile(join(root,key+'.source'),doc.bytes);
    await writeFile(join(root,key+'.review.json'),JSON.stringify(review));
  }
  async function read(value) {
    const url=new URL(value);
    const isStage=url.pathname==='/dota2/tournaments';
    if(!isStage) {
      assert.equal(url.pathname,'/dota2/matches');
      assert.equal(url.searchParams.get('filter[status]'),'not_started');
    }
    const i=Number(isStage ? url.searchParams.get('range[begin_at]').startsWith('2027-01-19') :
      url.searchParams.get('filter[serie_id]')==='22');
    f.calls.push((isStage?'stages':'matches')+i);
    const rows=(isStage?f.stages:f.matches)[i];
    if(rows instanceof Error) throw rows;
    return {fetchedAt:iso(),bytes:Buffer.from(JSON.stringify(rows)),
      page:{number:'1',size:'100',total:String(rows.length),hasNext:false}};
  }
  async function refreshCatalogue({baseDirectory}) {
    f.catalogues++;
    if(f.catalogueFails) throw Error('private catalogue error');
    const folder=join(baseDirectory,'dl31-catalog-test'+f.catalogues);
    await mkdir(folder);
    await writeFile(join(folder,'report.json'),JSON.stringify({format:'dl31-catalog-precheck-v1',checkedAt:iso(),
      sources:{valve:{ids:['99']},opendota:{ids:['99']},editions:{ids:['22']}}}));
  }
  async function observePages() {
    f.calls.push('pages');
    return {format:'h2-organizer-cycle-v1',checkedAt:iso(),pages:[
      {key:fissure,status:'section_unchanged',catalogue:{status:f.cards.length?'review_catalogue':'no_candidate',firstCards:f.cards}},
      {key:dl,status:'section_unchanged',editionRoute:{status:f.route}}]};
  }
  f.poll=()=>pollPublications({directory,organizers:root,now:()=>f.now,read,refreshCatalogue,observePages});
  f.next=()=>{f.now+=hour;return f.poll();};
  return f;
}

test('hourly receipt prevents repeated requests, announces each card, stage and pair only on change',async t=>{
  const f=await setup(t);
  const a=await f.poll();
  assert.equal(a.status,'unchanged');
  assert.deepEqual(f.calls,['stages0','stages1','pages']);
  assert.deepEqual(await publicationStatus(f.directory),a);
  f.now+=hour-1;
  const cached=await f.poll();
  assert.equal(cached.status,'cached');
  assert.equal(cached.sha256,a.sha256);
  assert.equal(f.calls.length,3);
  f.now++;
  f.stages[0]=[stage()];
  f.cards=[{status:'archived',url:'https://fissure.pro/events/fixture',sourceSha256:sha('fixture')}];
  f.matches[0]=[match([7])];
  const b=await f.poll();
  assert.deepEqual(b.editions[0].changes,['stages','fixtures','cards']);
  assert.deepEqual(b.editions[0].pairedMeetingIds,[]);
  assert.deepEqual(b.editions[1].changes,[]);
  f.matches[0]=[match([7,9])];
  const paired=await f.next();
  assert.deepEqual(paired.editions[0].changes,['pairs']);
  assert.deepEqual(paired.editions[0].pairedMeetingIds,['201']);
  f.matches[0]=[match([9,7])];
  assert.equal((await f.next()).status,'unchanged');
  f.matches[0]=[match([7,8])];
  f.cards[0].sourceSha256=sha('revision');
  assert.deepEqual((await f.next()).editions[0].changes,['pairs','cards']);
  assert.equal(f.catalogues,0);
  assert.equal(f.calls.includes('matches1'),false);
  assert.equal(paired.registrationPerformed || paired.activationAllowed || paired.targetOutcomesRequested,false);
});

test('one failed source preserves its comparison and the other tournament can still change',async t=>{
  const f=await setup(t);
  f.stages=[[stage()],[stage(true)]];
  f.matches=[[match([7,8])],[match([3,5],true)]];
  f.catalogueFails=true;
  const partial=await f.poll();
  assert.equal(partial.status,'incomplete');
  assert.equal(partial.editions[0].health,'ok');
  assert.deepEqual(partial.editions[0].pairedMeetingIds,['201']);
  assert.deepEqual(partial.editions[1].stageIds,['123']);
  assert.equal(partial.editions[1].health,'incomplete');
  assert(!JSON.stringify(partial).includes('private'));
  assert(!f.calls.includes('matches1'));
  f.catalogueFails=false;
  f.stages[0]=Error('unavailable');
  f.route='review_event_page';
  const next=await f.next();
  assert.equal(next.editions[0].stageIds,null);
  assert.equal(next.editions[0].pairedMeetingIds,null);
  assert.deepEqual(next.editions[1].changes,['fixtures','pairs','page']);
  f.stages[0]=[stage()];
  f.route='source_unavailable';
  const recovered=await f.next();
  assert.equal(recovered.editions[0].health,'ok');
  assert.deepEqual(recovered.editions[0].changes,[]);
  assert.equal(recovered.editions[1].health,'incomplete');
  f.route='review_event_page';
  assert.equal((await f.next()).status,'unchanged');
  assert.equal(f.catalogues,2);
  f.now+=24*hour;
  await f.next();
  assert.equal(f.catalogues,3);
});

test('a known stage without rows differs from unknown data and a pair withdrawn before start',async t=>{
  const f=await setup(t);
  f.stages[0]=[stage()];
  const empty=await f.poll();
  assert.equal(empty.editions[0].meetingCount,0);
  assert.equal(empty.editions[1].meetingCount,null);
  assert.deepEqual(empty.editions[0].changes,['stages']);
  f.matches[0]=[match([7,9])];
  await f.next();
  f.matches[0]=[match([7])];
  const pending=await f.next();
  assert.deepEqual(pending.editions[0].changes,['pairs']);
  assert.deepEqual(pending.editions[0].pairedMeetingIds,[]);
  assert.equal(pending.editions[0].meetingCount,1);
  f.matches[0]=[{...match([7,9]),status:'finished'}];
  const refused=await f.next();
  assert.equal(refused.editions[0].health,'incomplete');
  assert.equal(refused.editions[0].pairedMeetingIds,null);
  assert.deepEqual(refused.editions[0].changes,[]);
  assert.equal((await f.poll()).lastStatus,'incomplete');
});

test('unverified calendars close separately and no polls resume after both deadlines',async t=>{
  const f=await setup(t);
  f.now=Date.parse('2027-01-08T00:00:00Z');
  const partial=await f.poll();
  assert.deepEqual(partial.editions.map(e=>e.health),['closed','ok']);
  assert.deepEqual(f.calls,['stages1','pages']);
  f.now=Date.parse('2027-01-19T00:00:00Z');
  const closed=await f.poll();
  assert.equal(closed.status,'closed');
  assert.deepEqual(closed.editions.map(e=>e.health),['closed','closed']);
  const before=f.calls.length;
  assert.equal((await f.next()).sha256,closed.sha256);
  assert.equal(f.calls.length,before);
});

test('lock contention, clock rollback and receipt corruption stop before any repeat requests',async t=>{
  const f=await setup(t);
  for (const status of ['busy','cooldown']) {
    assert.deepEqual(await runMonitor({repository:{withH2ScheduleSlot:async()=>({status})}}),{status});
  }
  const first=await f.poll();
  f.now--;
  await assert.rejects(f.poll,/publication_clock_rollback/);
  f.now+=2*hour;
  await writeFile(join(f.directory,'poll-'+first.sha256+'.json'),'{}');
  await assert.rejects(f.poll,/publication_digest_mismatch/);
  assert.equal(f.calls.length,3);
});

test('replay checks the pinned chain, retains exact poll order and cannot register',async t=>{
  const f=await setup(t);
  const {watch}=organizerScheduleFixture();
  for (const row of watch.reviews) for (const stage of row.stages) {
    stage.beginAt=row.slots.find(m=>m.stageId===stage.id).scheduledAt;
  }
  const save=async(name,value)=>{
    const bytes=JSON.stringify(value);
    const hash=sha(bytes);
    await writeFile(join(f.directory,name+'-'+hash+'.json'),bytes);
    return hash;
  };
  await mkdir(f.directory);
  const summarySha256=await save('summary',{format:'h2-joint-readiness-summary-v2',
    watchSha256:await save('watch',watch),watchCheckedAt:watch.checkedAt,checkedAt:watch.checkedAt});
  const cycle=await save('organizers',{format:'h2-organizer-cycle-v1',checkedAt:watch.checkedAt,summarySha256,
    pages:[fissure,dl].map(key=>({key,status:'section_unchanged'}))});
  const [first,again]=await replayPublications(f.directory,[cycle,cycle]);
  assert.equal(first.status,'changed');
  assert.equal(first.editions[0].pairedMeetingIds.length,13);
  assert.equal(first.editions[1].pairedMeetingIds.length,12);
  assert.equal(again.status,'unchanged');
  assert.equal(again.registrationPerformed,false);
  assert.equal((await publicationStatus(f.directory)).status,'not_started');
  await writeFile(join(f.directory,'summary-'+summarySha256+'.json'),'{}');
  await assert.rejects(replayPublications(f.directory,[cycle]),/publication_digest_mismatch/);
});
