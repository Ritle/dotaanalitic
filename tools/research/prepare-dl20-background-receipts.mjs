import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {frozenExposures,idOverlap} from './bo3-independent-capacity.mjs';
import {assignSeriesIdentity,verifyMap} from './prepare-kuala-background-elo-draft.mjs';
import {canonicalOwners} from './recheck-2023-bo3-coverage-on-pc2.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {completeSeries} from './series-five-history.mjs';
import {pinned,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/', targetMeeting='787858';
const inputs={
  receiptPlan:[DIR+'bo3-2023-dpc-background-receipt-availability.json','826bf4a68cf876bac6bfed4c3fd918412fad350b1386da478001e3d392a3ce53'],
  coverage:[DIR+'bo3-2023-pc2-coverage-after-ten.json','de66306165c249f6effe057ca75cd1202d501f4badaffd71242dd3568a33a6de'],
  identity:[DIR+'bo3-2023-pc2-coverage-identity-snapshot.json','357b323c341df21bbf55630419aa7f77be98847178aa3335d486af28263ca4b9'],
  dpc:[DIR+'s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  open:[DIR+'bo3-2023-dl20-background-opendota.json','d4a51e3c03b91e694897143f7a87fc945a6b6b88bb59ad5a2155eb3b7e0fb8f7'],
  stratz1:[DIR+'bo3-2023-dl20-background-stratz-0.json','566f3cc6e35b2303174e0190bc08e8bb0e47de02e0f9dd1aeecd678f6fb6f237'],
  stratz2:[DIR+'bo3-2023-dl20-background-stratz-4.json','2bf2b708b8cadd6cb8f12d321971b105dc9275eeef6223cc0acabb010167a0ef'],
  stratz3:[DIR+'bo3-2023-dl20-background-stratz-8.json','df0377ad58e5580d4f738b5f54973244ebe938a557a10cfcf09d4af3e7e50b65']
};
const sorted=xs=>[...xs].sort();
const micros=s=>String(BigInt(s)*1000000n);
const openQuery=ids=>'SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.series_type,m.start_time,m.duration,'+
  'm.radiant_team_id::text,m.dire_team_id::text,m.lobby_type,m.radiant_win,l.tier '+
  'FROM matches m JOIN leagues l ON l.leagueid=m.leagueid '+
  'WHERE m.match_id IN ('+ids.join(',')+') ORDER BY m.match_id';
const fields='id seriesId leagueId startDateTime durationSeconds radiantTeamId direTeamId didRadiantWin players { playerSlot steamAccountId isRadiant }';
const stratzQuery=ids=>'query Dl20Background { '+ids.map(id=>'m'+id+': match(id:'+id+') { '+fields+' }').join(' ')+' }';

export function exactBackgroundScope(chosen,targetMaps){
  assert(chosen.length===4,'expected four complete background series');
  const ids=chosen.flatMap(x=>x.maps), denied=new Set(targetMaps);
  assert(ids.length===10&&new Set(ids).size===10&&ids.every(id=>/^\d{10}$/.test(id)),'invalid expected background scope');
  assert(ids.every(id=>!denied.has(id)),'target map in background scope');
  assert(new Set(chosen.map(x=>x.seriesId)).size===4,'duplicate background series');
  return ids;
}
function raw({body,sha256}){
  assert.equal(sha(body),sha256);
  const x=JSON.parse(body);
  assert(x.err===null&&x.rowCount===x.rows.length);
  return x.rows;
}
export function providerBody(receipt,provider,endpoint,query,ids){
  assert(receipt.provider===provider&&receipt.endpoint===endpoint&&receipt.query===query&&
    receipt.bodySha256===sha(receipt.body),'unexpected provider scope or bytes');
  assert.deepEqual(receipt.requestedMapIds,ids,'provider receipt map scope differs');
  const x=JSON.parse(receipt.body);
  assert(!x.err&&!x.errors,'provider errors');
  return x;
}
function index(rows,key,list) {
  const m=new Map(rows.map(r=>[key(r),r]));
  assert(m.size===rows.length&&m.size===list.length&&list.every(id=>m.has(id)),'unexpected provider map IDs');
  return m;
}
function sourceRef(x){return {endpoint:x.endpoint,fetchedAt:x.fetchedAt,bodySha256:x.bodySha256};}
export function playerCoverage(players,maps,minimum){
  const count=Object.fromEntries(players.map(id=>[id,0]));
  assert(Object.keys(count).length===10&&Number.isSafeInteger(minimum)&&minimum>0);
  for(const m of maps){
    const people=[...m.teamA,...m.teamB].map(x=>x.playerId);
    assert(people.length===10&&new Set(people).size===10&&people.every(Boolean),'invalid historical canonical map');
    for(const p of people)if(Object.hasOwn(count,p))count[p]++;
  }
  const short=Object.entries(count).filter(([,n])=>n<minimum);
  return {minimumFound:Math.min(...Object.values(count)),required:minimum,passed:short.length===0,short,perPlayer:count};
}

async function run(output){
  const d=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  assert.equal(d.coverage.captureSha256,inputs.identity[1]);
  const plan=d.receiptPlan.targets.find(x=>x.meetingId===targetMeeting);
  const target=d.coverage.rows.find(x=>x.meetingId===targetMeeting);
  assert(target?.after.strict&&target.archivalPossibility&&target.noRecordedOverlap&&target.cutoff===plan.cutoff,
    'target scope changed');
  const ids=exactBackgroundScope(plan.chosen,d.coverage.rows.flatMap(x=>x.mapIds));
  const open=providerBody(d.open,'opendota','https://api.opendota.com/api/explorer',openQuery(ids),ids);
  assert.equal(open.rowCount,ids.length);
  const openIndex=index(open.rows,r=>r.match_id,ids);
  const sourceIndex=new Map();
  for(const [i,s] of [d.stratz1,d.stratz2,d.stratz3].entries()){
    const chunk=ids.slice(i*4,i*4+4);
    const x=providerBody(s,'stratz','https://api.stratz.com/graphql',stratzQuery(chunk),chunk);
    assert.deepEqual(sorted(Object.keys(x.data)),sorted(chunk.map(id=>'m'+id)));
    for(const [id,m] of index(Object.values(x.data),m=>String(m?.id),chunk))sourceIndex.set(id,{m,s});
  }
  const old=d.dpc.batches.flatMap(p=>{
    const rows=raw(p);assert(rows.every(r=>r.total===rows.length),'incomplete DPC archive');
    return rows;
  });
  assert.equal(new Set(old.map(m=>m.match_id)).size,old.length);
  const groups=Map.groupBy(old,r=>r.series_id);
  const tiers=new Map(raw(d.dpc.catalogue).map(x=>[x.leagueid,x.tier]));
  const owners=canonicalOwners(d.identity.dbProofs);
  const slots=lineup(d.earlier.accounts.rows.filter(x=>x.match_id===target.firstMapId));
  assert(slots&&slots.every(a=>owners[a]));
  const firstTen=slots.map(a=>owners[a]);
  const cutoff=Date.parse(plan.cutoff)/1000;
  const exclusions=await frozenExposures();
  for(const [k,list] of Object.entries(d.identity.registry.inventory))for(const id of list)exclusions[k].add(id);
  const history=[], series=[];
  for(const g of plan.chosen){
    assert(g.seriesId!==target.seriesId&&g.completedAt<cutoff&&!idOverlap(exclusions,{seriesId:g.seriesId,mapIds:g.maps}),
      'background series scope or exclusion changed');
    assert([2,3].includes(g.maps.length));
    const earlier=groups.get(g.seriesId).toSorted((a,b)=>a.start_time-b.start_time);
    assert.deepEqual(earlier.map(x=>x.match_id),g.maps,'DPC full group no longer matches');
    const maps=earlier.map(raw=>{
      const o=openIndex.get(raw.match_id),{m,s}=sourceIndex.get(raw.match_id);
      const meta={...raw,series_type:1,leagueid:String(raw.leagueid),tier:tiers.get(raw.leagueid),
        radiant_team_id:String(raw.radiant_team_id),dire_team_id:String(raw.dire_team_id)};
      return {...verifyMap(meta,o,m,[d.open.fetchedAt,s.fetchedAt]),
        sourceReceipts:{opendota:sourceRef(d.open),stratz:sourceRef(s)}};
    });
    const native={id:g.seriesId,league:String(earlier[0].leagueid),teams:[maps[0].radiant,maps[0].dire],
      maps:g.maps,start:earlier[0].start_time};
    assert(earlier.every(r=>String(r.leagueid)===native.league),'mixed history league');
    const ended=completeSeries(native,3,maps);
    assert(ended&&ended.end===micros(g.completedAt),'background series is not terminal');
    const scanned=assignSeriesIdentity(maps,new Map(Object.entries(owners)));
    assert(scanned.canonicalComplete,'background canonical lineups changed');
    for(const [i,m] of maps.entries()){
      history.push({matchId:m.id,seriesKey:'opendota:'+g.seriesId,leagueId:native.league,isPro:true,
        startedAtUs:m.start,completedAtUs:m.end,seriesCompletedAtUs:ended.end,knownAt:null,
        teamASide:'radiant',teamAWon:m.radiantWon,teamA:scanned.maps[i].teamA,teamB:scanned.maps[i].teamB,
        providerTeams:{radiant:m.radiant,dire:m.dire},sourceReceipts:m.sourceReceipts});
    }
    series.push({seriesId:g.seriesId,leagueId:native.league,verifiedMaps:maps.length,
      verifiedTerminal:true,completedAtUs:ended.end});
  }
  const coverage=playerCoverage(firstTen,history,5);
  assert(coverage.passed);
  const result={format:'bo3-dl20-bounded-background-elo-input-v1',status:'verified_background_shortlist_only',
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),
    target:{meetingId:targetMeeting,cutoff:plan.cutoff},context:{historyMapsInDpcPool:plan.allBackgroundMaps,
      verifiedShortlist:history.length,nativeBackgroundSeries:series.length,historyFloor:coverage},
    historyAvailability:'retrospective_current_receipts_only',series,history,
    completeEloHistory:false,targetOutcomesRead:false,forecastingPerformed:false,workingDatabaseWrites:0,
    independentlyAdmitted:0,activationAllowed:false};
  const text=JSON.stringify(result,null,2)+'\n';
  await writeFile(output,text,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(text),mapCount:history.length,series:series.length,
    minimum:coverage.minimumFound,pool:plan.allBackgroundMaps,targetOutcomeRead:false}));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [output,...more]=process.argv.slice(2);
  assert(output&&!more.length,'expected a new local report path');
  await run(output);
}
