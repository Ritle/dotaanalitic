import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  standings:['.tools/bo5-four-placement-rows.json','49cd5d13af2952953ed3a658cb2b63f605ea63bb967bf69c13f5a9e36280b18e'],
  timing:['.tools/s3-09-bo5-historical-rest.json','1167d0365f88f13cc6566a6c3d753a3a611e739055ba9437a6ada7b943ee81ee'],
  exposure:['.tools/bo5-seven-registry.json','bee93f94c5d5568b840a8ac8f77b7a6e92f00b9f353fda9cd09404681c25b33a']
};
const years=[
  ['2020','2020-calendar','2020-calendar','3d63a44a699b8789dedf082a2dc18ecdeaa7d68b5e6b56aaf40de53c48a98e40'],
  ['2021','2021-calendar','2021-calendar','fe8487e36476a09b6f78661798b594471ae1dea3767687de7168b39239e7a45a'],
  ['2022','2022-schedule','2022','2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223']
];
const one=items=>{assert.equal(items.length,1,'ambiguous or missing binding');return items[0];};

function teamIds(fixture) {
  assert.equal(fixture.opponents.length,2);
  const ids=fixture.opponents.map(o=>o.id);
  assert(ids.every(id=>Number.isSafeInteger(id)&&id>0) && ids[0]!==ids[1]);
  return ids;
}

export function resolveRoute(standing,final,upper,lower) {
  const finalists=teamIds(final);
  assert(final.format===5 && final.status==='finished' && final.forfeit===false);
  const byName=name=>final.opponents.filter(o=>o.name===name).map(o=>o.id);
  const first=byName(standing.winner), second=byName(standing.runnerUp);
  assert(standing.winner!==standing.runnerUp && first.length<=1 && second.length<=1 &&
    (first.length || second.length) && (!first.length || !second.includes(first[0])),'ambiguous finalist identity');
  const champion=first[0]??one(finalists.filter(id=>id!==second[0]));
  for(const feeder of [upper,lower].filter(Boolean)){
    assert(feeder.format===3 && feeder.forfeit===false && feeder.status==='finished' && feeder.stage===final.stage);
    assert(Date.parse(feeder.beginAt)<Date.parse(feeder.endAt) && Date.parse(feeder.endAt)<Date.parse(final.beginAt));
  }
  const upperIds=upper?teamIds(upper):[];
  const lowerIds=lower?teamIds(lower):[];
  const upperFinalists=upperIds.filter(id=>finalists.includes(id));
  const lowerFinalists=lowerIds.filter(id=>finalists.includes(id));
  if(upper) assert(upperFinalists.length>0,'upper winner missing from final');
  if(lower) assert.equal(lowerFinalists.length,1,'ambiguous lower finalist');
  const fromLower=lowerFinalists[0];
  const fromUpper=lower?one(finalists.filter(id=>id!==fromLower)):(upperFinalists.length===1?upperFinalists[0]:null);
  if(upper && lower) {
    assert(Date.parse(upper.endAt)<Date.parse(lower.beginAt));
    assert(upperIds.includes(fromUpper) && lowerIds.includes(one(upperIds.filter(id=>id!==fromUpper))),
      'inconsistent upper-to-lower progression');
  }
  return {championId:String(champion),identity:first.length?'winner_name':'other_finalist_than_named_runner_up',
    upperTeamId:fromUpper===null?null:String(fromUpper),
    lowerTeamId:fromUpper===null?null:String(one(finalists.filter(id=>id!==fromUpper))),
    championRoute:fromUpper===null?null:champion===fromUpper?'upper':'lower'};
}

async function run(){
  const [standings,timing,exposure]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  const rows=[],sources=[...Object.values(inputs)];
  for(const [year,inputName,reviewName,reviewSha] of years){
    const calendarPin=one(timing.inputs.filter(([file])=>file==='.tools/s3-09-bo3-'+inputName+'-input.json'));
    const reviewPin=['docs/evidence/s3-09-bo3-'+reviewName+'-review.json',reviewSha];
    const [calendar,review]=await Promise.all([pinned(...calendarPin),pinned(...reviewPin)]);
    sources.push(calendarPin,reviewPin);
    const editions=calendar.editions??calendar.base.sources.map(s=>s.source);
    for(const standing of standings.rows.filter(r=>r.date.endsWith(year))){
      const route=one(timing.rows.filter(r=>r.series===standing.series && r.league===standing.league && r.status==='verified'));
      const edition=one(editions.filter(e=>e.leagueId===standing.league));
      const bindings=one(review.editions.filter(e=>e.leagueId===standing.league)).matches;
      const fixture=id=>one(edition.meetings.rows.filter(f=>String(f.id)===id));
      const final=fixture(standing.pandaScore);
      const rounds={};
      for(const branch of ['upper','lower']){
        const {series,endedAt}=route[branch];
        assert(Date.parse(endedAt)<Date.parse(route.finalStart));
        if(!exposure.inventory.openDotaSeriesIds.includes(series)) continue;
        const binding=one(bindings.filter(b=>b.seriesId===series));
        assert(binding.membership==='verified_node' || binding.status==='schedule_bound');
        assert(exposure.inventory.pandaScoreMeetingIds.includes(binding.meetingId));
        assert(binding.direct===true || binding.disclosure===(branch==='upper'?
          'ONLY_ONE_PARTICIPANT_IN_KNOWN_FINAL':'ELIMINATION_BEFORE_KNOWN_FINAL'));
        const f=fixture(binding.meetingId);
        rounds[branch]={series,meetingId:binding.meetingId,fixture:f};
      }
      const result=resolveRoute(standing,final,rounds.upper?.fixture,rounds.lower?.fixture);
      const proof=Object.fromEntries(['upper','lower'].map(branch=>{
        const r=rounds[branch];
        return [branch,r?{series:r.series,meetingId:r.meetingId,opponents:r.fixture.opponents,endedAt:route[branch].endedAt}:
          {series:route[branch].series,status:'outside_prior_exposure'}];
      }));
      rows.push({event:standing.event,series:standing.series,pandaScore:standing.pandaScore,winner:standing.winner,
        opponents:final.opponents,finalStart:route.finalStart,rounds:proof,...result});
    }
  }
  assert.equal(new Set(rows.map(r=>r.series)).size,standings.rows.length);
  return {format:'bo5-four-champion-routes-v1',registration:'45fed10',sources,independent:false,rows,
    upperWins:rows.filter(r=>r.championRoute==='upper').length,lowerWins:rows.filter(r=>r.championRoute==='lower').length,
    unresolved:rows.filter(r=>r.championRoute===null).length};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
