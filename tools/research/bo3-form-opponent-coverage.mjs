import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {evaluateRollingStudy} from './bo3-rolling-development.mjs';
import {recentForm} from './bo5-recent-form.mjs';

const source=['.tools/s3-09-bo3-recent-form.json','5cd5f0218aad7d96fa1b683ed2146a579a82731a3b83b862d8b0345e16dc5b92'];
const minimum=V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;

export function auditWindow({target,maps,reasons,row},frozen) {
  const teams=[frozen.teamA.players,frozen.teamB.players];
  const required=new Set(teams.flat().flatMap(p=>p.mapIds));
  const details=new Map(), form=recentForm(target);
  function observe(entry,delta,count,means) {
    form.observe(entry,delta);
    const id=String(entry.id);
    if (!required.has(id)) return;
    const sides=[entry.a,entry.b].map((members,i)=>{
      const priorCounts=members.map(p=>count(p.playerId));
      const meanElo=Math.min(...priorCounts)>=minimum?means[i]:null;
      return {accounts:members.map(p=>p.accountId),priorCounts,meanElo};
    });
    const expectedA=sides.every(side=>side.meanElo!==null)?eloLink(means[0]-means[1]):null;
    details.set(id,{id,start:String(entry.start),end:String(entry.end),sides,expectedA});
  }
  const replay=replayRolling(maps,[],target,reasons,'per_map',observe);
  assert.deepEqual(replay,row.baseline);
  const checked=form.finish();
  for (const key of ['teamA','teamB']) assert.deepEqual(checked[key],frozen[key],'frozen player windows or scores changed');
  assert.equal(details.size,required.size);
  const players=teams.map(side=>side.map(({account,mapIds})=>{
    const games=mapIds.map(id=>{
      const map=details.get(id);
      const own=map.sides.findIndex(s=>s.accounts.includes(account));
      assert(own>=0);
      const opponent=map.sides[1-own];
      return {id,opponent:opponent.meanElo!==null,both:map.expectedA!==null,
        unseen:opponent.priorCounts.includes(0)};
    });
    return {account,games};
  }));
  return {id:row.seriesId,edition:row.edition,cutoff:target.cutoffAtUs,players,maps:[...details.values()]};
}

export function summarize(rows) {
  const teams=rows.flatMap(r=>r.players), players=teams.flat(), games=players.flatMap(p=>p.games);
  const ids=new Set(games.map(g=>g.id));
  function coverage(field) {
    const missing=games.filter(g=>!g[field]),missingIds=new Set(missing.map(g=>g.id));
    const readyIds=new Set(games.filter(g=>g[field]).map(g=>g.id));
    const thresholds={};
    for (const threshold of [1,5,20]) {
      const playerReady=p=>p.games.filter(g=>g[field]).length>=threshold;
      const teamReady=side=>side.length===5 && side.every(playerReady);
      thresholds[threshold]={players:players.filter(playerReady).length,teams:teams.filter(teamReady).length,
        series:rows.filter(r=>r.players.every(teamReady)).length};
    }
    return {readyUses:games.length-missing.length,missingUses:missing.length,distinctReady:readyIds.size,
      distinctMissing:missingIds.size,distinctMixed:[...readyIds].filter(id=>missingIds.has(id)).length,thresholds};
  }
  const missingOpponent=games.filter(g=>!g.opponent);
  return {series:rows.length,teams:teams.length,playerSlots:players.length,uniqueAccounts:new Set(players.map(p=>p.account)).size,
    uses:games.length,unusedWindowSlots:20*players.length-games.length,distinctMaps:ids.size,
    opponent:coverage('opponent'),both:coverage('both'),
    missingOpponentWithUnseen:missingOpponent.filter(g=>g.unseen).length,
    missingOpponentWithOneToFour:missingOpponent.filter(g=>!g.unseen).length};
}

export async function evaluate() {
  const parent=await pinned(...source);
  const frozen=parent.rows.filter(r=>r.baseline);
  const byId=new Map(frozen.map(r=>[r.seriesId,r]));
  assert.equal(frozen.length,128);
  assert.equal(byId.size,frozen.length);
  const rows=[];
  const replay=await evaluateRollingStudy(context=>{
    const saved=byId.get(context.row.seriesId);
    if (!saved) return;
    assert.equal(context.target.cutoffAtUs,saved.cutoffAtUs);
    assert.equal(context.row.edition,saved.edition);
    rows.push(auditWindow(context,saved.baseline));
  });
  assert.deepEqual(rows.map(r=>r.id),frozen.map(r=>r.seriesId));
  assert.equal(sha(JSON.stringify(replay,null,2)+'\n'),parent.parentSha);
  const byEdition=Object.fromEntries([...Map.groupBy(rows,r=>r.edition)].map(([edition,group])=>[edition,summarize(group)]));
  return {format:'bo3-form-opponent-coverage-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'2659e89',source,historyPolicy:'frozen_background_only_at_event_completion',
    minimum,window:20,summary:summarize(rows),byEdition,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [path,...extra]=process.argv.slice(2);
  assert(path && !extra.length,'expected a new output path');
  const result=await evaluate(),body=JSON.stringify(result)+'\n';
  await writeFile(path,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.summary));
}
