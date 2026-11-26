import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {parallelBindings} from './review-bo3-2023-schedule.mjs';
import {eligibleGroups,screenRoster} from './review-bo3-dpc-history.mjs';

const digests = {input:'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  previous:'45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82'};
// Only these editions had a documented finalist pair in the earlier search.
// Their BO3 require an additional bracket-level disclosure check.
const reviewedFinalists = new Map([['14173',['OG','TSM']],['14388',['OG','Team Aster']]]);
const editionIds = {13994:[4435,7652,7651,7664,7665],14173:[4636,8078,8079,8069],
  14391:[4857,8503,8504,8505],14417:[4910,8607,8608,8676],14388:[4960,8736,8737,8738],14268:[5182,9155,9156,9165]};
const readDistinct = (rows,key) => {
  const index = new Map(rows.map(r => [key(r),r]));
  assert.equal(index.size,rows.length,'Duplicate receipt key');
  return index;
};

export function finalistHoldIds(fixtures,names) {
  if (!names) return new Set();
  const finals = fixtures.filter(f => f.format===5 && f.status==='finished');
  assert.equal(finals.length,1,'Finalist identities need review');
  const [final] = finals;
  assert(final.forfeit===false && final.opponents.length===2 && names.every(n=>final.opponents.some(o=>o.name===n)));
  const ids = new Set(final.opponents.map(o => o.id));
  assert(ids.size===2 && [...ids].every(id => Number.isSafeInteger(id) && id>0));
  return ids;
}

function priorHistory(input,protectedIds) {
  const {history,identities}=input;
  const identity=new Map(identities.identities.filter(r=>r.status==='verified' && r.playerId && r.observationIds.length)
    .map(r=>[r.account,r.playerId]));
  const candidates=history.receipts.flatMap(batch=>batch.rows);
  const leagues=new Set(candidates.filter(r=>['professional','premium'].includes(r.tier) &&
    !Object.hasOwn(editionIds,r.leagueid)).map(r=>r.leagueid));
  const maps=history.groups.flatMap(batch=>{
    assert(batch.rows.length && batch.rows.every(m=>m.total===batch.rows.length),'Partial history batch');
    return batch.rows;
  });
  const byMap=readDistinct(maps,m=>m.match_id);
  for(const r of candidates){
    const m=byMap.get(r.match_id);
    assert(m && m.series_id===r.series_id && m.leagueid===r.leagueid && m.start_time===r.start_time &&
      m.start_time+m.duration===r.end_time,'Historical source disagreement');
  }
  const {accepted,rejected}=eligibleGroups(maps,protectedIds,leagues,identity);
  return {accepted,rejected,identity};
}

// Use only the already public finalist pair and this BO3's outgoing edges.
// Do not follow later lineups, identify a winning side or read any score.
export function bracketDisclosure(node,final,finalistCount) {
  if(finalistCount===0) return null;
  assert(node && node.type===2 && final.type===3 && node.node!==final.node &&
    Number.isInteger(node.loss) && node.loss>=0 && Number.isInteger(node.win) && node.win>0);
  if (node.win===final.node) assert(final.parents.includes(node.node),'Final edge is not reciprocal');
  if (node.loss===0) {
    assert.equal(finalistCount,1,'Both finalists cannot survive the same elimination BO3');
    return 'ELIMINATION_BEFORE_KNOWN_FINAL';
  }
  return node.win===final.node && finalistCount===1 ? 'ONLY_ONE_PARTICIPANT_IN_KNOWN_FINAL' : 'SCOPE_REVIEW';
}

export function review(input,previous) {
  const {base,history}=input;
  const inventory=base.registry.inventory;
  const protectedIds={maps:new Set(inventory.mapIds),series:new Set(inventory.openDotaSeriesIds)};
  const targetMaps=previous.metadata.rows.filter(m=>Object.hasOwn(editionIds,m.leagueid));
  for(const m of targetMaps){protectedIds.maps.add(m.match_id);protectedIds.series.add(m.series_id);}
  const grids=new Map(previous.grids.map(g=>[new URL(g.url).searchParams.get('league_id'),g.grid]));
  for(const id of Object.keys(editionIds))for(const n of [...grids.get(id).nodes,...grids.get(id).infos]){
    protectedIds.series.add(n.seriesId);
    for(const map of n.maps)protectedIds.maps.add(map);
  }
  const prior=priorHistory(input,protectedIds);
  const slots=Object.groupBy(history.roster.rows,r=>r.match_id);
  const teamByMap=readDistinct(input.teams.rows,r=>r.match_id);
  const targets=readDistinct(base.targets,t=>t.series);
  assert.equal(targets.size,63);
  assert.deepEqual(base.sources.map(e=>e.source.leagueId).sort(),Object.keys(editionIds).sort());
  const editions=base.sources.map(({source,refs})=>{
    const {leagueId,edition,meetings}=source;
    const [panda,...stages]=editionIds[leagueId];
    assert.equal(String(panda),edition);
    assert.equal(meetings.sources.length,Math.ceil(meetings.total/100));
    assert(meetings.sources.every((s,i)=>{
      const u=new URL(s.url);
      return u.origin==='https://api.pandascore.co' && u.pathname==='/dota2/matches' &&
        u.searchParams.get('filter[serie_id]')===edition && u.searchParams.get('page')===String(i+1);
    }));
    const grid=grids.get(leagueId);
    const rows=targetMaps.filter(m=>String(m.leagueid)===leagueId);
    const mapGroups=Object.groupBy(rows,m=>m.series_id);
    const refSet=new Set(refs);
    assert.deepEqual(refSet,new Set(base.targets.filter(t=>t.leagueId===leagueId).map(t=>t.series)));
    for(const id of refs){
      const group=mapGroups[id].toSorted((a,b)=>Number(a.start_time)-Number(b.start_time)),first=group[0];
      assert(!inventory.openDotaSeriesIds.includes(id) && !group.some(m=>inventory.mapIds.includes(m.match_id)));
      const binding=bindSeries(group.map(m=>m.match_id),grid);
      assert(!binding.issues.length && binding.nodes[0].seriesId===id && first.match_id===targets.get(id).firstMap &&
        first.start_time===targets.get(id).start,'Candidate first map or cutoff changed');
    }
    const report=reviewEdition(source,{leagueId,edition,stages},rows,{leagueId,candidateSeriesIds:refs},inventory);
    assert(report.stages.every(s=>s.unfinishedOrLate===0),'Unknown denominator');
    const parallel=parallelBindings(report,meetings.rows,mapGroups,teamByMap);
    const holdIds=finalistHoldIds(meetings.rows,reviewedFinalists.get(leagueId));
    const playoff=input.brackets[leagueId]?.nodes.filter(n=>n.group.at(-1)==='Playoffs')??[];
    const finals=playoff.filter(n=>n.type===3 && n.win===0 && n.loss===0);
    if(holdIds.size) {
      assert.equal(finals.length,1);
      const finalMeeting=meetings.rows.find(f=>f.format===5 && f.status==='finished');
      const games=finalMeeting.games.filter(g=>g.status==='finished').sort((a,b)=>a.position-b.position);
      const maps=mapGroups[finals[0].series].toSorted((a,b)=>Number(a.start_time)-Number(b.start_time));
      assert(maps.length>=3 && maps.length<=5 && maps.length===games.length &&
        maps.every((m,i)=>m.series_type===2 && games[i].position===i+1 && games[i].forfeit===false &&
          Number(m.start_time)*1000<Date.parse(games[i].endAt) &&
          (Number(m.start_time)+m.duration)*1000>Date.parse(games[i].beginAt)), 'Unbound final');
    }
    const bySeries=readDistinct(playoff.filter(n=>n.series>0),n=>String(n.series));
    const fixtures=readDistinct(meetings.rows,m=>String(m.id));
    const linked=new Set();
    const matches=report.meetings.map(m=>{
      const binding=parallel.get(m.meetingId);
      if(!binding && m.status!=='requires_identity_evidence')return m;
      const id=binding?.seriesId??m.candidates[0];
      if(!refSet.has(id)||inventory.pandaScoreMeetingIds.includes(m.meetingId))return m;
      assert(!linked.has(id), 'A native series cannot be assigned to two meetings');
      linked.add(id);
      const target=targets.get(id), accounts=lineup(slots[target.firstMap]??[]);
      const inputs=accounts ? screenRoster(accounts,Number(target.start),prior.accepted,prior.identity) : null;
      const opponents=fixtures.get(m.meetingId).opponents;
      assert.equal(opponents.length,2);
      const disclosure=bracketDisclosure(bySeries.get(id),finals[0],opponents.filter(o=>holdIds.has(o.id)).length);
      return {...m,status:'schedule_bound',seriesId:id,firstMap:target.firstMap,startedAt:new Date(Number(target.start)*1000).toISOString(),
        binding:binding?'parallel_opponents':'map_intervals',finalistHold:disclosure!==null,disclosure,
        fullRoster:!!accounts,fiveEarlier:inputs?.fiveNumeric??false,
        tenVerified:inputs?.unresolvedTargetAccounts.length===0 && new Set(accounts.map(a=>prior.identity.get(a))).size===10,
        fiveVerified:inputs?.fiveVerified??false,shortHistory:inputs?.shortHistory??null};
    });
    const bound=matches.filter(m=>m.status==='schedule_bound');
    const unmatchedTargets=refs.filter(id=>!linked.has(id));
    return {name:source.name,leagueId,edition,listed:meetings.total,stages:report.stages,finishedBo3:report.finishedBo3,
      initial:refs.length,bound:bound.length,unbound:unmatchedTargets,
      fullRosters:bound.filter(m=>m.fullRoster).length,numericHistory:bound.filter(m=>m.fiveEarlier).length,
      tenVerified:bound.filter(m=>m.tenVerified).length,verifiedHistory:bound.filter(m=>m.fiveVerified).length,
      finalistHold:bound.filter(m=>m.finalistHold).length,
      forced:bound.filter(m=>m.disclosure && m.disclosure!=='SCOPE_REVIEW').length,matches};
  });
  const count=field=>editions.reduce((sum,e)=>sum+e[field],0);
  return {format:'bo3-2022-schedule-and-roster-review-v1',digests,registryObservedAt:base.registry.observedAt,
    revisions:base.registry.revisions,identityObservedAt:input.identities.observedAt,editions,
    summary:Object.fromEntries(['listed','finishedBo3','initial','bound','fullRosters','numericHistory','tenVerified','verifiedHistory','finalistHold','forced'].map(k=>[k,count(k)])),
    witnessPool:{series:prior.accepted.length,maps:prior.accepted.reduce((n,g)=>n+g.accounts.length,0),rejected:prior.rejected},
    independentSeriesAdmitted:0,seriesScored:0};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [input,previous,out,...more]=process.argv.slice(2);assert(input&&previous&&out&&!more.length);
  const pinned=async(path,expected)=>{
    const b=await readFile(path);assert.equal(createHash('sha256').update(b).digest('hex'),expected,'Evidence digest mismatch');
    return JSON.parse(b);
  };
  const report=review(await pinned(input,digests.input),await pinned(previous,digests.previous));
  await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(report.summary);
}
