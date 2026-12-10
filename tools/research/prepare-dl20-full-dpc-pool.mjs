import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {frozenExposures,idOverlap} from './bo3-independent-capacity.mjs';
import {assignSeriesIdentity,verifyMap} from './prepare-kuala-background-elo-draft.mjs';
import {canonicalOwners} from './recheck-2023-bo3-coverage-on-pc2.mjs';
import {eligibleGroups} from './review-bo3-dpc-history.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {completeSeries} from './series-five-history.mjs';
import {playerCoverage,providerBody} from './prepare-dl20-background-receipts.mjs';
import {pinned,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/', targetMeeting='787858';
const inputs={
  verified:[DIR+'bo3-2023-dl20-background-verified.json','76d02fc8a8f61a6639194308042e324ca8319cfee87f7e4eb86c43052e0e348d'],
  receiptPlan:[DIR+'bo3-2023-dpc-background-receipt-availability.json','826bf4a68cf876bac6bfed4c3fd918412fad350b1386da478001e3d392a3ce53'],
  coverage:[DIR+'bo3-2023-pc2-coverage-after-ten.json','de66306165c249f6effe057ca75cd1202d501f4badaffd71242dd3568a33a6de'],
  identity:[DIR+'bo3-2023-pc2-coverage-identity-snapshot.json','357b323c341df21bbf55630419aa7f77be98847178aa3335d486af28263ca4b9'],
  dpc:[DIR+'s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8'],
  schedule:[DIR+'s3-09-bo3-2023-schedule-input.json','f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925']
};
const compare=(a,b)=>a<b?-1:a>b?1:0;
const sorted=xs=>[...xs].sort(compare);
const isMapId=a=>typeof a==='string'&&/^\d{10}$/.test(a);
const micros=s=>String(BigInt(s)*1000000n);
const membership=[DIR+'bo3-2023-dl20-dpc-series-membership.json','46d33daeda578bcb38998002e605e10d8ce77abc7dea03e07fba0ee629edae55'];
const splitPairs=[
  {leagueId:'15140',nativeSeriesIds:['766420','766435'],groupKey:'0_381',
    url:'https://stats.ru.spectral.gg/lrg2/?league=dpc_2023_s2_all_upp_div&mod=regions-region107-matches'},
  {leagueId:'15335',nativeSeriesIds:['778690','778718'],groupKey:'0_114',
    url:'https://stats.ru.spectral.gg/lrg2/?league=dpc_2023_s3_all_both_div&mod=teams-profiles-team8255888-matches'}
];
const openEndpoint='https://api.opendota.com/api/explorer', stratzEndpoint='https://api.stratz.com/graphql';
const openQuery=ids=>'SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.series_type,m.start_time,m.duration,'+
  'm.radiant_team_id::text,m.dire_team_id::text,m.lobby_type,m.radiant_win,l.tier '+
  'FROM matches m JOIN leagues l ON l.leagueid=m.leagueid '+
  'WHERE m.match_id IN ('+ids.join(',')+') ORDER BY m.match_id';
const fields='id seriesId leagueId startDateTime durationSeconds radiantTeamId direTeamId didRadiantWin players { playerSlot steamAccountId isRadiant }';
const stratzQuery=ids=>'query Dl20BackgroundFull { '+ids.map(id=>'m'+id+': match(id:'+id+') { '+fields+' }').join(' ')+' }';

export function remainingScope(groups,checked,protectedIds) {
  const given=new Set(checked), pending=[], skipped=[];
  const all=groups.flatMap(g=>g.mapIds);
  assert(all.every(isMapId)&&new Set(all).size===all.length&&given.size===checked.length&&checked.every(id=>all.includes(id)),
    'invalid or duplicate map in scope');
  for(const g of groups){
    assert(g.mapIds.length&&!(g.mapIds.some(id=>given.has(id))&&!g.mapIds.every(id=>given.has(id))),
      'partial previously verified background series');
    if(g.mapIds.some(id=>protectedIds.has(id))) {
      assert(!g.mapIds.some(id=>given.has(id)),'previously verified map now on exclusion list');
      skipped.push(g.seriesId);
    }else if(!g.mapIds.every(id=>given.has(id))) pending.push(...g.mapIds);
  }
  return {pending,skipped};
}
export function reconcileSplitGroups(groups,pairs,projection,pendingIds) {
  const native=new Map(groups.map(g=>[g.seriesId,g]));
  const pending=new Set(pendingIds), used=new Set(), merged=[];
  assert.equal(native.size,groups.length,'duplicate native series');
  assert(projection.format==='spectral-series-membership-projection-v1'&&projection.groups.length===pairs.length,
    'invalid membership projection');
  for(const p of pairs){
    const siblings=p.nativeSeriesIds.map(id=>native.get(id));
    assert(siblings.length===2&&new Set(p.nativeSeriesIds).size===2&&siblings.every(g=>
      g&&g.leagueId===p.leagueId&&g.mapIds.length===1&&pending.has(g.mapIds[0])&&!used.has(g.seriesId)),
    'split membership crosses excluded, prior or invalid native groups');
    const matches=projection.groups.filter(x=>x.url===p.url&&x.groupKey===p.groupKey);
    assert.equal(matches.length,1,'no unique archived series');
    const [proof]=matches;
    const mapIds=siblings.flatMap(g=>g.mapIds);
    assert.deepEqual(sorted(proof.mapIds),sorted(mapIds),'archive does not list exactly the planned maps');
    assert(/^[a-f0-9]{64}$/.test(proof.bodySha256)&&Number.isFinite(Date.parse(proof.fetchedAt)),
      'invalid archive source clock or digest');
    for (const id of p.nativeSeriesIds) used.add(id);
    merged.push({seriesId:['dpc-reconciled',p.leagueId,...p.nativeSeriesIds].join(':'),
      leagueId:p.leagueId,nativeSeriesIds:p.nativeSeriesIds,mapIds,
      completedAt:Math.max(...siblings.map(g=>g.completedAt)),membershipSource:proof});
  }
  return [...groups.filter(g=>!used.has(g.seriesId)),...merged];
}
function unwrap({body,sha256}){
  assert.equal(sha(body),sha256);
  const x=JSON.parse(body);
  assert(x.err===null&&x.rowCount===x.rows.length);
  return x.rows;
}
async function load(){
  const d=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  assert.equal(d.coverage.captureSha256,inputs.identity[1]);
  const target=d.coverage.rows.find(x=>x.meetingId===targetMeeting);
  const planned=d.receiptPlan.targets.find(x=>x.meetingId===targetMeeting);
  assert(target?.after.strict&&target.archivalPossibility&&target.noRecordedOverlap&&planned.cutoff===target.cutoff);
  assert(d.verified.target.meetingId===targetMeeting&&d.verified.target.cutoff===target.cutoff&&d.verified.targetOutcomesRead===false);
  const cutoff=Date.parse(target.cutoff)/1000, owners=canonicalOwners(d.identity.dbProofs);
  const opening=lineup(d.earlier.accounts.rows.filter(x=>x.match_id===target.firstMapId));
  assert(opening&&opening.every(a=>owners[a]));
  const players=opening.map(a=>owners[a]), wanted=new Set(players);
  assert.equal(wanted.size,10);
  const tiers=new Map(unwrap(d.dpc.catalogue).map(x=>[x.leagueid,x.tier]));
  const old=d.dpc.batches.flatMap(p=>{
    const rows=unwrap(p);
    assert(rows.every(r=>r.total===rows.length),'incomplete DPC archive');
    return rows;
  });
  const archived=Map.groupBy(old,r=>r.series_id);
  const grid=d.earlier.grids.flatMap(g=>[...g.grid.nodes,...g.grid.infos]);
  const oldExcluded={maps:new Set([...d.earlier.inventory.mapIds,...d.schedule.registry.inventory.mapIds,
    ...d.earlier.metadata.rows.map(m=>m.match_id),...grid.flatMap(n=>n.maps)]),
    series:new Set([...d.earlier.inventory.openDotaSeriesIds,...d.schedule.registry.inventory.openDotaSeriesIds,
      ...d.earlier.metadata.rows.map(m=>m.series_id),...grid.map(n=>n.seriesId)])};
  const {accepted}=eligibleGroups(old,oldExcluded,
    new Set([...tiers].filter(([,tier])=>['professional','premium'].includes(tier)).map(([id])=>id)),new Map());
  const groups=accepted.filter(g=>g.completedAt<cutoff&&g.accounts.every(map=>
    map.every(a=>owners[a])&&new Set(map.map(a=>owners[a])).size===10)
    &&g.accounts.some(as=>as.some(a=>wanted.has(owners[a])))).map(g=>{
    const rows=archived.get(g.series).toSorted((a,b)=>a.start_time-b.start_time);
    assert.equal(rows.length,g.accounts.length);
    assert(rows.every(r=>r.leagueid===rows[0].leagueid)&&rows.at(-1).start_time+rows.at(-1).duration===g.completedAt);
    return {seriesId:g.series,mapIds:rows.map(r=>r.match_id),leagueId:String(rows[0].leagueid),completedAt:g.completedAt};
  }).sort((a,b)=>a.completedAt-b.completedAt||compare(a.seriesId,b.seriesId));
  const all=groups.flatMap(g=>g.mapIds), targetMaps=new Set(d.coverage.rows.flatMap(x=>x.mapIds));
  assert(all.every(id=>!targetMaps.has(id))&&groups.every(g=>g.seriesId!==target.seriesId),'evaluation target entered background pool');
  assert.equal(groups.length,planned.allBackgroundSeries);
  assert.equal(all.length,planned.allBackgroundMaps);
  const exclusions=await frozenExposures();
  for(const [k,list] of Object.entries(d.identity.registry.inventory))for(const id of list)exclusions[k].add(id);
  const protectedIds=new Set(groups.filter(g=>idOverlap(exclusions,g)).flatMap(g=>g.mapIds));
  const checked=d.verified.history.map(m=>m.matchId);
  const {pending,skipped}=remainingScope(groups,checked,protectedIds);
  const plan={format:'bo3-dl20-full-dpc-plan-v1',
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),
    targetMeeting,cutoff:target.cutoff,groups,priorMaps:sorted(checked),pending,skipped,targetOutcomeRequestAllowed:false};
  return {plan,d,archived,tiers,owners,players};
}
const json=x=>JSON.stringify(x,null,2)+'\n';

async function fetchBounded(endpoint,query,ids,provider){
  const u=new URL(endpoint), init={redirect:'error',signal:AbortSignal.timeout(30000)};
  if(provider==='opendota')u.searchParams.set('sql',query);
  else {
    const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
    assert(token&&!/[\r\n]/.test(token),'STRATZ token unavailable');
    Object.assign(init,{method:'POST',headers:{'User-Agent':'STRATZ_API',Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({query})});
  }
  const r=await fetch(u,init);
  if(!r.ok)throw Error(provider+' HTTP '+r.status);
  const body=await r.text(),x=JSON.parse(body);
  assert(!x.err&&!x.errors,provider+' query rejected');
  return {provider,endpoint,query,requestedMapIds:ids,fetchedAt:new Date().toISOString(),bodySha256:sha(body),body};
}
function jobs(ids){
  assert(ids.length&&ids.every(isMapId));
  return [{provider:'opendota',endpoint:openEndpoint,query:openQuery(ids),ids,suffix:'opendota'},
    ...Array.from({length:Math.ceil(ids.length/4)},(_,i)=>{
      const chunk=ids.slice(i*4,i*4+4);
      return {provider:'stratz',endpoint:stratzEndpoint,query:stratzQuery(chunk),ids:chunk,suffix:'stratz-'+i};
    })];
}
async function capture(plan,prefix){
  for(const [i,j] of jobs(plan.pending).entries()){
    const out=prefix+'-'+j.suffix+'.json';
    try{
      const cached=JSON.parse(await readFile(out));
      providerBody(cached,j.provider,j.endpoint,j.query,j.ids);
      continue;
    }catch(e){if(e.code!=='ENOENT')throw e;}
    if(i>1)await delay(1500);
    const v=await fetchBounded(j.endpoint,j.query,j.ids,j.provider), body=json(v);
    await writeFile(out,body,{flag:'wx'});
    console.log(JSON.stringify({provider:j.provider,requested:j.ids.length,sha256:sha(body)}));
  }
}
function acceptRows(rows,ids,toId){
  const m=new Map(rows.map(x=>[toId(x),x]));
  assert(m.size===rows.length&&[...m.keys()].every(id=>ids.includes(id)),'unexpected provider map IDs');
  return m;
}
function source(r){return {endpoint:r.endpoint,fetchedAt:r.fetchedAt,bodySha256:r.bodySha256};}
async function replay(input,prefix,output){
  const {plan,d,archived,tiers,owners,players}=input, refs={};
  const open=new Map(), stratz=new Map();
  for(const j of jobs(plan.pending)){
    const bytes=await readFile(prefix+'-'+j.suffix+'.json'), r=JSON.parse(bytes);
    refs[j.suffix]=sha(bytes);
    const data=providerBody(r,j.provider,j.endpoint,j.query,j.ids);
    if(j.provider==='opendota'){
      assert.equal(data.rowCount,data.rows.length);
      for(const [id,m] of acceptRows(data.rows,j.ids,m=>m.match_id))open.set(id,{m,r});
    }else {
      assert.deepEqual(sorted(Object.keys(data.data)),sorted(j.ids.map(id=>'m'+id)));
      for(const [id,m] of acceptRows(Object.values(data.data).filter(Boolean),j.ids,m=>String(m.id)))stratz.set(id,{m,r});
    }
  }
  const prior=new Map(d.verified.history.map(m=>[m.matchId,m]));
  const history=[], series=[], blocked=[];
  const groups=reconcileSplitGroups(plan.groups,splitPairs,await pinned(...membership),plan.pending);
  for(const g of groups){
    if(plan.skipped.includes(g.seriesId)){blocked.push({seriesId:g.seriesId,reason:'known_exclusion'});continue;}
    if(g.mapIds.every(id=>prior.has(id))){
      history.push(...g.mapIds.map(id=>prior.get(id)));
      series.push({seriesId:g.seriesId,maps:g.mapIds.length,source:'previous_verified_shortlist'});
      continue;
    }
    const raw=(g.nativeSeriesIds??[g.seriesId]).flatMap(id=>archived.get(id)).sort((a,b)=>a.start_time-b.start_time);
    assert.deepEqual(raw.map(m=>m.match_id),g.mapIds);
    const missing=g.mapIds.filter(id=>!open.has(id)||!stratz.has(id));
    if(missing.length){blocked.push({seriesId:g.seriesId,reason:'missing_provider_receipt',mapIds:missing});continue;}
    try{
      const verified=raw.map(x=>{
        const a=open.get(x.match_id), b=stratz.get(x.match_id), type=a.m.series_type;
        assert([1,2].includes(type),'prior BO format not verified');
        return {...verifyMap({...x,leagueid:String(x.leagueid),tier:tiers.get(x.leagueid),series_type:type,
          radiant_team_id:String(x.radiant_team_id),dire_team_id:String(x.dire_team_id)},a.m,b.m,[a.r.fetchedAt,b.r.fetchedAt]),
          bestOf:type===1?3:5,sourceReceipts:{opendota:source(a.r),stratz:source(b.r)}};
      });
      const first=verified[0];
      assert(verified.every(x=>x.bestOf===first.bestOf),'mixed prior BO format');
      if(g.nativeSeriesIds) assert.equal(first.bestOf,3,'reconciled archive group is not a BO3');
      const native={id:g.seriesId,league:g.leagueId,teams:[first.radiant,first.dire],maps:g.mapIds,start:raw[0].start_time};
      const end=completeSeries(native,first.bestOf,verified);
      assert(end&&end.end===micros(g.completedAt),'nonterminal prior series');
      const identity=assignSeriesIdentity(verified,new Map(Object.entries(owners)));
      assert(identity.canonicalComplete,'prior canonical identity conflict');
      const rows=verified.map((m,i)=>({matchId:m.id,seriesKey:g.nativeSeriesIds?g.seriesId:'opendota:'+g.seriesId,
        nativeSeriesId:String(raw[i].series_id),leagueId:g.leagueId,isPro:true,
        startedAtUs:m.start,completedAtUs:m.end,seriesCompletedAtUs:end.end,knownAt:null,
        teamASide:'radiant',teamAWon:m.radiantWon,teamA:identity.maps[i].teamA,teamB:identity.maps[i].teamB,
        providerTeams:{radiant:m.radiant,dire:m.dire},sourceReceipts:m.sourceReceipts}));
      history.push(...rows);
      series.push({seriesId:g.seriesId,maps:rows.length,source:'opendota_and_stratz',
        ...(g.nativeSeriesIds&&{nativeSeriesIds:g.nativeSeriesIds,membershipSource:g.membershipSource})});
    }catch(e){
      if(e.name!=='AssertionError')throw e;
      blocked.push({seriesId:g.seriesId,reason:'provider_or_identity_mismatch',detail:e.message.split('\n')[0]});
    }
  }
  history.sort((a,b)=>compare(BigInt(a.startedAtUs),BigInt(b.startedAtUs))||compare(a.matchId,b.matchId));
  assert.equal(new Set(history.map(m=>m.matchId)).size,history.length);
  assert(history.every(m=>BigInt(m.seriesCompletedAtUs)<BigInt(Date.parse(plan.cutoff))*1000n),
    'future background map or series');
  const complete=blocked.length===0;
  assert(!complete||(history.length===plan.groups.flatMap(g=>g.mapIds).length&&series.length===groups.length),
    'complete pool lost maps or series');
  const result={format:'bo3-dl20-dpc-chronological-background-v1',planSha256:sha(json(plan)),receiptSha256:refs,
    seriesMembershipSha256:membership[1],
    target:{meetingId:targetMeeting,cutoff:plan.cutoff},context:{plannedDpcMaps:plan.groups.flatMap(g=>g.mapIds).length,
      verifiedMaps:history.length,historyFloor:playerCoverage(players,history,5)},series,blocked,history,
    completeAuditedDpcPool:complete,completeGlobalCareerHistory:false,
    outcomeAvailabilityBasis:'retrospective_current_receipts_only',targetOutcomesRead:false,forecastingPerformed:false,
    independentlyAdmitted:0,activationAllowed:false,workingDatabaseWrites:0};
  const body=json(result);
  await writeFile(output,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),maps:history.length,series:series.length,
    minimum:result.context.historyFloor.minimumFound,blocked,targetOutcomesRead:false}));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [mode,path,out,...extra]=process.argv.slice(2);
  assert(path&&!extra.length&&((['plan','capture'].includes(mode)&&!out)||(mode==='replay'&&out)),
    'plan FILE | capture RECEIPT_PREFIX | replay RECEIPT_PREFIX FILE');
  const input=await load();
  const {plan}=input;
  if(mode==='plan'){
    const bytes=json(plan);
    await writeFile(path,bytes,{flag:'wx'});
    console.log(JSON.stringify({sha256:sha(bytes),maps:plan.groups.flatMap(g=>g.mapIds).length,series:plan.groups.length,
      prior:plan.priorMaps.length,pending:plan.pending.length,skipped:plan.skipped}));
  }else if(mode==='capture'){
    assert(plan.pending.length===36&&plan.skipped.length===0,'new scope differs, stop before fetching outcomes');
    await capture(plan,path);
  }else await replay(input,path,out);
}
