/** Reproduce the archived H2 controls, then freeze both builders before each series. */
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {digest} from './post-draft-dataset.mjs';
import {checkHistory,compute,frozenInputs,historyBuilders,sidesFromReceipt} from './recover-h3-pari-h2.mjs';

export function alignTeams(targets, frozen, seriesKey) {
  const anchors = targets.filter(t => frozen.has(t.matchId));
  assert(anchors.length && anchors.length === targets.length - 1);
  const local = anchors.map(t => {
    const row = frozen.get(t.matchId);
    assert(row.pairedEligible && row.seriesKey === seriesKey && ['radiant','dire'].includes(row.teamASide));
    const i = Number(row.teamASide === 'dire');
    return [t.teams[i],t.teams[1-i],row.teamAId,row.teamBId];
  });
  const [a,b,x,y] = local[0];
  assert(a && b && a !== b && x && y && x !== y);
  for (const binding of local) assert.deepEqual(binding,local[0],'organization_conflict');
  return targets.map(t => {
    assert.deepEqual([...t.teams].sort(),[a,b].sort(),'wrong_teams');
    return t.teams[0] === a ? 'radiant' : 'dire';
  });
}

async function recover(base, {groups,selectedAt}) {
  const {h2,ref,frozen,features} = await frozenInputs(base);
  const builders = await historyBuilders(base,h2,selectedAt);
  const revision = digest(groups);
  const ids = new Set(Object.values(groups).flat().map(t => t.matchId));
  assert(ids.size === 5 && Date.parse(selectedAt) <= Date.now());
  const before = builders.excluding(ids);
  const rows = {}, controls = [];
  for (const [sid,targets] of Object.entries(groups)) {
    const key = JSON.stringify(['opendota',sid]);
    const aligned = alignTeams(targets,frozen,key);
    assert.deepEqual(h2.rows.filter(r => r.seriesKey === key).map(r => r.matchId).sort(),
      targets.map(t => t.matchId).filter(id => frozen.has(id)).sort());
    for (const [i,t] of targets.entries()) {
      const {matchId,startedAtUs} = t;
      const teamASide = aligned[i];
      const sides = sidesFromReceipt(t.players,builders.accounts,teamASide);
      const old = frozen.get(matchId);
      if (old) {
        const feature = features.get(matchId).feature;
        const {scenario} = feature;
        assert.equal(scenario.cutoffAtUs,startedAtUs);
        assert.equal(old.startedAt,new Date(Number(BigInt(startedAtUs)/1000n)).toISOString());
        const sorted = side => [...side].sort((a,b) => Number(a.accountId)-Number(b.accountId));
        assert.deepEqual(sides.map(sorted),[scenario.teamA,scenario.teamB].map(sorted));
        const original = compute(t,sides,selectedAt,builders,revision);
        assert.deepEqual(original.values,h2.featureOrder.map(k => old.inputs[k]),'archived_h2_parity');
        assert.deepEqual(original.practice.history.usedMatchIds,feature.history.usedMatchIds);
        controls.push(matchId);
      } else {
        assert(!builders.candidates.has(matchId) && !builders.history.has(matchId));
      }
      const target = {...t,startedAtUs:targets[0].startedAtUs};
      const {elo,practice,values} = compute(target,sides,selectedAt,before,revision);
      const reverse = compute(target,[sides[1],sides[0]],selectedAt,before,revision);
      assert(values.every((v,k) => Math.abs(v+reverse.values[k]) <= 1e-12));
      for (const r of [elo,practice]) checkHistory(r.history.usedMatchIds,builders.history,target,sid,ids);
      const players = [...practice.teamA,...practice.teamB];
      rows[matchId] = {teamASide,cutoffAtUs:target.startedAtUs,h2:values,
        lineupSha256:digest(t.players),minimumPlayerMaps:elo.coverage.minimumPlayerMaps,
        historyMaps:elo.coverage.nRaw,eloHistorySha256:digest(elo.history.usedMatchIds),
        practiceMaps:practice.history.usedMatchIds.length,practiceHistorySha256:digest(practice.history.usedMatchIds),
        zeroObservedPractice:players.filter(p => p.nRaw === 0).length,
        unknownHeroObservations:players.reduce((n,p) => n+p.heroUnknownMaps,0)};
    }
  }
  assert.equal(controls.length,3);
  return {rows,controls,revision,historyAsOf:builders.historyAsOf,featureOrder:h2.featureOrder,
    sources:{h2:ref.sha256,history:builders.historySha256,practiceRuntime:builders.runtimeSha256,
      manifest:h2.manifestSha256,features:h2.artifacts.features.sha256}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    assert(input.length < 32768);
  }
  process.stdout.write(JSON.stringify(await recover(process.argv[2],JSON.parse(input))));
}
