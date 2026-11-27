import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {evaluate} from './bo3-five-replay.mjs';
import {baselineSha} from './bo3-fresh-history-scope.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {compareCoverage} from './bo3-premier-replay.mjs';
import {sha, pinned} from './bo3-premier-details.mjs';
import {loadInventory, inventorySha, verifyPage, sourceQuery} from './bo3-fresh-paired-source.mjs';
import {deriveGate} from './bo3-fresh-paired-screen.mjs';

const gateSha = '46063ad8b8d2571c73ce224192dfc00ba640c630e98a4ff543577d0eaaab3404';
const resultsSha = '4027a6e328783233030bada6f9538116186d2f9438e4a2d497b6120402240e42';
const slots = [0,1,2,3,4,128,129,130,131,132];
const steam = id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && BigInt(id)<4294967295n;

export function verifiedMap(row, witness, member, at) {
  for (const field of ['id','league','start_time','duration','tier','radiant','dire','players'])
    assert.deepEqual(row[field],witness[field],row.id+' '+field);
  for (const field of ['id','league','start_time','duration','series'])
    assert.equal(row[field],member[field],row.id+' '+field);
  assert(row.lobby_type === 1 && ['professional','premium'].includes(row.tier));
  assert(/^[1-9]\d*$/.test(row.series) && typeof row.radiant_win === 'boolean');
  assert(row.radiant !== row.dire && [row.radiant,row.dire].every(id=>/^[1-9]\d*$/.test(id)));
  assert(Number.isSafeInteger(row.start_time) && Number.isSafeInteger(row.duration) && row.duration>0);
  assert(Date.parse(at) >= (row.start_time + row.duration)*1000);
  assert.deepEqual(row.players.map(([slot])=>slot),slots);
  const accounts = row.players.map(([,id])=>id);
  assert(accounts.every(steam) && new Set(accounts).size === 10);
  return {matchId:row.id,seriesKey:'opendota:'+row.series,isPro:true,
    startedAtUs:String(BigInt(row.start_time)*1000000n),completedAtUs:String(BigInt(row.start_time+row.duration)*1000000n),
    accounts,teamAWon:row.radiant_win};
}

export function resolveRoster(identities) {
  const byAccount = Map.groupBy(identities.filter(i=>i.provider==='opendota'),i=>i.externalAccountId);
  const verified = identities.filter(i=>i.provider==='opendota' && i.status==='verified');
  const byPlayer = Map.groupBy(verified,i=>i.playerId);
  return accountId => {
    const bindings = byAccount.get(accountId) ?? [];
    if (!bindings.length) {
      // A separate research rating for this Steam account. Persist no local person or alias.
      return {accountId,playerId:'-'+accountId};
    }
    const keys = new Set(bindings.filter(i=>i.status==='verified').map(i=>i.playerId));
    if (keys.size !== 1 || bindings.some(i=>!['verified','provisional'].includes(i.status))) return null;
    const [playerId] = keys;
    assert(/^[1-9]\d*$/.test(playerId));
    if (byPlayer.get(playerId).some(i=>i.externalAccountId!==accountId)) return null;
    return {playerId,accountId};
  };
}

function metrics(rows) {
  const {pairedBefore:before,pairedAfter:after} = compareCoverage(rows);
  return {before,after,changed:rows.filter(r=>r.before!==r.after).length,
    flipped:rows.filter(r=>Math.sign(r.before-0.5)!==Math.sign(r.after-0.5)).length,
    deltaBrier:after.brier-before.brier,deltaLogLoss:after.logLoss-before.logLoss};
}

export async function paired(gatePath, resultsPath, sourcePath, inspectHistory) {
  const [inventory,gate,results] = await Promise.all([loadInventory(),pinned(gatePath,gateSha),pinned(resultsPath,resultsSha)]);
  assert.equal(gate.inventorySha,inventorySha);
  assert.deepEqual(await deriveGate(gate.inputs,inventory),{allowed:gate.allowed,held:gate.held});
  const input = await pinned(sourcePath,inventory.sourceBundleSha256);
  const witnesses = new Map();
  for(const page of Object.values(input.explorer)) {
    assert.equal(sha(page.body),page.sha256);
    for(const r of JSON.parse(page.body).rows) {
      if(witnesses.has(r.id)) assert.deepEqual(witnesses.get(r.id),r);
      witnesses.set(r.id,r);
    }
  }
  const members = new Map(JSON.parse(gate.inputs.membership.body).rows.map(m=>[m.id,m]));
  const outcomes = verifyPage(results,sourceQuery('outcomes',gate.allowed));
  assert.deepEqual(outcomes.map(r=>r.id).sort(),gate.allowed.toSorted());
  const maps = outcomes.map(r=>verifiedMap(r,witnesses.get(r.id),members.get(r.id),results.fetchedAt));
  const targets = new Map(inventory.rows.map(r=>[r.seriesId,r]));
  const history = new Map(), identityHolds = [], forecasts = new Map(), usedIds = new Set();
  const checkedAccounts = new Map();
  let initialized = false;
  const baseline = await evaluate(({seriesId,target,used,reasons,after:before,identities})=>{
    if (!initialized) {
      const resolve = resolveRoster(identities);
      for(const m of maps) {
        const players=m.accounts.map(resolve);
        if(players.some(p=>!p)) {identityHolds.push(m.matchId);continue;}
        assert.equal(new Set(players.map(p=>p.playerId)).size,10);
        for(const p of players) checkedAccounts.set(p.accountId,p.playerId);
        history.set(m.matchId,{...m,teamA:players.slice(0,5),teamB:players.slice(5)});
      }
      initialized = true;
    }
    for(const m of used) for(const p of [...m.teamA,...m.teamB]) {
      if(checkedAccounts.has(p.accountId)) assert.equal(checkedAccounts.get(p.accountId),p.playerId,'split historical rating');
    }
    const t=targets.get(seriesId);
    assert.deepEqual([...target.teamA,...target.teamB].map(p=>p.accountId),t.accounts);
    assert.equal(BigInt(target.cutoffAtUs),BigInt(Date.parse(t.cutoffAt))*1000n);
    assert.equal(t.timelyIds.length,0);
    const added=t.additionalIds.filter(id=>history.has(id));
    for (const id of added) usedIds.add(id);
    const additions = added.map(id=>history.get(id));
    const estimate=replayRolling([...used,...additions],[],target,reasons);
    assert(Number.isFinite(estimate.difference));
    const after=eloLink(estimate.difference);
    if(!added.length) assert.equal(after,before,'unchanged history produced a different probability');
    inspectHistory?.({seriesId,target,used,additions,reasons,before,after});
    forecasts.set(seriesId,{before,after,added});
  });
  assert.equal(sha(JSON.stringify(baseline,null,2)+'\n'),baselineSha,'old replay differs');
  const rows=baseline.rows.filter(r=>r.after!==null).map(r=>{
    const pair=forecasts.get(r.seriesId);
    assert.equal(pair.before,r.after);
    return {seriesId:r.seriesId,edition:r.edition,cutoffAt:targets.get(r.seriesId).cutoffAt,teamAWon:r.teamAWon,...pair};
  });
  assert.equal(rows.length,143);
  const byEdition=Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.edition)).map(([edition,group])=>[edition,metrics(group)]));
  return {format:'bo3-fresh-paired-replay-v1',purpose:'conditional_development',independent:false,deployable:false,
    inventorySha,gateSha,resultsSha,baselineSha,allowed:gate.allowed.length,held:gate.held.length,
    identityHolds,usedMaps:usedIds.size,withAdditions:rows.filter(r=>r.added.length).length,
    documentedAdditions:0,pooled:metrics(rows),byEdition,rows};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [gate,results,source,out] = process.argv.slice(2);
  const report=await paired(gate,results,source);
  const bytes=JSON.stringify(report)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(JSON.stringify({...report,rows:undefined,identityHolds:report.identityHolds.length,sha256:sha(bytes)}));
}
