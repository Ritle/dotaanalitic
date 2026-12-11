import assert from 'node:assert/strict';
import test from 'node:test';
import {checkH2FutureWatch} from '../../tools/research/check-h2-future-watch.mjs';

const now = () => Date.parse('2026-12-11T00:00:00Z');
const received = (rows, extra={}) => ({
  bytes:Buffer.from(JSON.stringify(rows)), fetchedAt:new Date(now()).toISOString(),
  page:{number:'1',size:'100',total:String(rows.length),hasNext:false,...extra},
});
const catalogue = (ids=[]) => ({format:'dl31-catalog-precheck-v1',checkedAt:new Date(now()).toISOString(),
  sources:{valve:{ids:ids.length?['701']:[]},opendota:{ids:ids.length?['701']:[]},editions:{ids}}});
const stage = ({name='Group A', edition='FISSURE next event', league=33, series=35, id=36,
  at='2027-01-09T05:00:00Z'}={}) => ({
  id,name,begin_at:at,league:{id:league,name:edition},serie:{id:series,full_name:edition},
});
const fixture = (status='not_started') => ({id:37,league_id:33,serie_id:35,tournament_id:36,
  status,videogame:{slug:'dota-2'},scheduled_at:'2027-01-09T08:00:00Z',number_of_games:3,opponents:[],
  winning_team_id:null,results:[{score:0}]});

test('empty stage pages do not trigger match requests',async()=>{
  const requested=[];
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    requested.push(new URL(value).pathname);return received([]);
  }});
  assert.deepEqual(requested,['/dota2/tournaments','/dota2/tournaments']);
  assert(report.reviews.every(r=>r.status==='no_provider_stage_candidates' && !r.registrationAllowed));
  assert.equal(report.targetOutcomesRequested,false);
});

test('FISSURE only reads not-started fixtures and does not promote provider clocks to verified starts',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/tournaments')) return received(
      url.searchParams.get('range[begin_at]').startsWith('2027-01-08')?[stage(),stage({name:'Open Qualifier',id:38})]:[]);
    assert.equal(url.pathname,'/dota2/matches');
    assert.equal(url.searchParams.get('filter[status]'),'not_started');
    assert.equal(url.searchParams.get('filter[serie_id]'),'35');
    return received([fixture()]);
  }});
  assert.equal(report.reviews[0].status,'provider_schedule_pending_official_crosscheck');
  assert.equal(report.reviews[0].firstObservedStart,'2027-01-09T08:00:00.000Z');
  assert.equal(report.reviews[0].verifiedFirstStart,null);
  assert.equal(report.reviews[0].stages.length,1);
  assert(!('results' in report.reviews[0].slots[0]));
  assert.equal(report.registrationPerformed,false);
});

test('uncorroborated DL31 editions and ambiguous FISSURE editions do not trigger match requests',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(['201']),read:async value=>{
    const url=new URL(value);
    assert.equal(url.pathname,'/dota2/tournaments');
    return received(url.searchParams.get('range[begin_at]').startsWith('2027-01-08')
      ? [stage(),stage({id:40,series:41})]
      : [stage({edition:'DreamLeague Season 31',league:4125,series:202,id:42,at:'2027-01-20T05:00:00Z'})]);
  }});
  assert.deepEqual(report.reviews.map(r=>r.status),['ambiguous_provider_edition','dl31_catalogue_crosscheck_required']);
});

test('incomplete pages, started fixtures, and reached windows cannot become ready',async()=>{
  const report=await checkH2FutureWatch({now,dl31Catalogue:catalogue(),read:async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/matches'))return received([fixture('running')]);
    return url.searchParams.get('range[begin_at]').startsWith('2027-01-08')
      ?received([stage()]):received([],{total:'101',hasNext:true});
  }});
  assert(report.reviews.every(r=>r.status==='source_check_incomplete' && r.slots.length===0));
  assert.equal(report.reviews[1].error,'provider_page_incomplete');
  const past=await checkH2FutureWatch({now:()=>Date.parse('2027-01-20T00:00:00Z'),dl31Catalogue:catalogue(),
    read:async()=>assert.fail('never query a reached window')});
  assert(past.reviews.every(r=>r.status==='watch_window_reached'));
});

test('DL31 reads a provider schedule only with a fresh matching main-event catalogue',async()=>{
  const dl31Stage=stage({edition:'DreamLeague: Season 31',league:4125,series:201,id:42,at:'2027-01-20T05:00:00Z'});
  const read=async value=>{
    const url=new URL(value);
    if(url.pathname.endsWith('/tournaments'))return received(
      url.searchParams.get('range[begin_at]').startsWith('2027-01-19')?[dl31Stage]:[]);
    assert.equal(url.searchParams.get('filter[status]'),'not_started');
    assert.equal(url.searchParams.get('filter[serie_id]'),'201');
    return received([{...fixture(),league_id:4125,serie_id:201,tournament_id:42,scheduled_at:'2027-01-20T06:00:00Z'}]);
  };
  const ready=await checkH2FutureWatch({now,dl31Catalogue:catalogue(['201']),read});
  assert.equal(ready.reviews[1].slots.length,1);
  assert.equal(ready.reviews[1].firstObservedStart,'2027-01-20T06:00:00.000Z');
  assert.equal(ready.reviews[1].verifiedFirstStart,null);
  const stale=await checkH2FutureWatch({now,dl31Catalogue:{...catalogue(['201']),checkedAt:'2026-12-09T23:59:59Z'},read});
  assert.equal(stale.reviews[1].slots.length,0);
  assert.equal(stale.reviews[1].status,'dl31_catalogue_crosscheck_required');
});
