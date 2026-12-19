// Read-only historical view. The final stays outside enrollment and all model datasets.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {V1_FEATURE_PROFILE} from '../../packages/contracts/dist/index.js';
import {inspectMatch} from '../../scripts/lib/match-quality.mjs';
import {pinned,sha} from './research-inputs.mjs';

const archiveSha='b4ca609d3db2c2c401be80589706fc8d559fabb539fd8e73390e4253e5c506c3';
const protocols='.tools/dl30-exposure-sync/protocols/';
const iso=seconds=>new Date(seconds*1000).toISOString();

export function checkBo5(matches,ids,series,history) {
  assert(matches.length>=3 && matches.length<=5 && new Set(ids).size===matches.length,'incomplete_bo5');
  assert.deepEqual(matches.map(m=>String(m.match_id)),ids,'wrong_map_order');
  const teams=[matches[0].radiant_team_id,matches[0].dire_team_id];
  assert(teams.every(t=>Number.isSafeInteger(t)&&t>0) && teams[0]!==teams[1],'invalid_teams');
  const wins=new Map(teams.map(t=>[t,0]));
  let end=0;
  for(const m of matches) {
    assert(m.series_type===2 && String(m.series_id)===series && m.lobby_type===1 &&
      m.leagueid===matches[0].leagueid && typeof m.radiant_win==='boolean','wrong_bo5');
    assert(m.radiant_team_id!==m.dire_team_id && wins.has(m.radiant_team_id) && wins.has(m.dire_team_id),'team_mismatch');
    assert(Number.isSafeInteger(m.start_time)&&m.start_time>=end && Number.isSafeInteger(m.duration)&&m.duration>0,'overlap');
    assert(Math.max(...wins.values())<3,'after_deciding_map');
    const winner=m.radiant_win?m.radiant_team_id:m.dire_team_id;
    wins.set(winner,wins.get(winner)+1);
    end=m.start_time+m.duration;
  }
  assert(Math.max(...wins.values())===3,'unfinished_series');
  assert(history.every(h=>h.isPro===true && !ids.includes(h.matchId) &&
    h.seriesKey!==JSON.stringify(['opendota',series]) &&
    BigInt(h.completedAtUs)<BigInt(matches[0].start_time)*1000000n),'unsafe_history');
}

export function checkPicks(m) {
  const {flags}=inspectMatch(m,String(m.match_id));
  assert(flags.identity_10 && flags.teams_2 && flags.heroes_10_unique && flags.draft_structurally_consistent,'invalid_draft');
  const actions=m.picks_bans.toSorted((a,b)=>a.order-b.order);
  assert(actions.every((a,i)=>a.order===i && [0,1].includes(a.team) && typeof a.is_pick==='boolean' &&
    Number.isInteger(a.hero_id) && a.hero_id>0) && new Set(actions.map(a=>a.hero_id)).size===actions.length,'invalid_actions');
  for(const team of [0,1]){
    const picks=actions.filter(a=>a.team===team && a.is_pick).map(a=>a.hero_id);
    const actual=m.players.filter(p=>(p.player_slot<128?0:1)===team).map(p=>p.hero_id);
    assert.deepEqual(picks.sort(),actual.sort(),'pick_side_mismatch');
  }
  return actions;
}

async function generate(historyDir) {
  const {compileDl31SourceRuntime}=await import('./build-dl31-source-archive.mjs');
  compileDl31SourceRuntime();
  const {inspectConditionalSources}=await import('./conditional-future-source-binding.mjs');
  const {buildConditionalFutureFeatures}=await import('../../.tools/s304-future-runtime/conditional-future-holdout.mjs');
  const proof=await pinned('docs/evidence/s3-09-dl30-pc1-receipts.json','8b88e03af84a86c8dd4fc4182a0059a207e8056d6d5a39568fe58bca1bdb1ee8');
  const archive=await pinned('.tools/dl30-receipt-audit/pc1/window-archive.json',archiveSha);
  const old=await pinned(historyDir+'/history.json','78c8f175eccef06e4024c2941cee8f21cc2dcd23d69672dd6d4f3c1b48cb6f64');
  const {basis}=await pinned(historyDir+'/manifest.json','7c079ced9b5f3d9ebdc857fa229b64c5ee3e797d5117d5c92e716cf2e7964b60');
  const catalogue=await pinned(protocols+'heroes.json','a00ea14b014003a4cf01f882e01f7159138ccf3679b817384596f988a04f5f7f');
  const names=new Map(JSON.parse(catalogue.rawBody).map(h=>[h.id,h.localized_name]));
  const hero=id=>{assert(names.has(id),'unknown_hero');return names.get(id);};
  const ids=proof.contextOnly, series='1178900';
  assert(!archive.syntheticOnly && ids.every(id=>!archive.targetMapIds.includes(id)));
  for(const k of ['teams','identities','historyMapIds'])assert.deepEqual(archive[k],old[k]);
  const {rows}=inspectConditionalSources(archive);
  const byId=new Map(rows.map(row=>[row.matchId,row]));
  const targets=ids.map(id=>byId.get(id)),prior=archive.historyMapIds.map(id=>byId.get(id));
  assert.deepEqual(prior.map(p=>p.receipt),old.receipts);
  assert([...targets,...prior].every(r=>!r.reasons.length && r.target && r.history && r.heroHistory));
  const matches=targets.map(row=>JSON.parse(row.receipt.rawBody));
  checkBo5(matches,ids,series,prior.map(r=>r.history));
  const snapshotAtUs=String(BigInt(Date.parse(archive.recordedAt))*1000n);
  const history={schemaVersion:1,profile:V1_FEATURE_PROFILE,sourceFingerprint:archiveSha,
    identityRevision:basis.identityRevision,warmupFromAtUs:basis.warmupFromAtUs,snapshotAtUs,syntheticOnly:false,
    identities:archive.identities,maps:prior.map(r=>r.history)};
  const heroHistory={format:'verified-player-hero-history-v1',sourceSha256:archiveSha,syntheticOnly:false,snapshotAtUs,
    fromAtUs:basis.warmupFromAtUs,toAtUs:snapshotAtUs,maps:prior.map(r=>r.heroHistory)};
  const maps=[];
  for(const [i,{target,receipt}] of targets.entries()) {
    const m=matches[i],actions=checkPicks(m);
    const source=JSON.parse(await readFile(protocols+target.matchId+'.json','utf8'));
    assert(sha(source.rawBody)===receipt.originalPayloadSha256,'original_changed');
    const players=JSON.parse(source.rawBody).players;
    const features=buildConditionalFutureFeatures({format:'conditional-future-feature-input-v1',target,history,heroHistory});
    assert(features.heroSnapshot && !features.scoringPerformed && !features.independentTest,'missing_practice');
    const practice=[...features.heroSnapshot.teamA,...features.heroSnapshot.teamB];
    const sides=['radiant','dire'].map((side,team)=>{
      const sideActions=actions.filter(a=>a.team===team);
      const picks=sideActions.filter(a=>a.is_pick).map(a=>{
        const player=players.find(p=>p.hero_id===a.hero_id);
        const row=practice.find(p=>p.heroId===a.hero_id && p.accountId===String(player.account_id));
        assert(row && target.players.some(p=>p.accountId===row.accountId && p.slot===player.player_slot && p.heroId===row.heroId));
        return {name:player.name?.trim()||null,hero:hero(a.hero_id),onHero:row.nRaw,total:row.priorProMaps};
      });
      return {team:m[side+'_team'].name,side,picks,bans:sideActions.filter(a=>!a.is_pick).map(a=>hero(a.hero_id))};
    });
    maps.push({id:target.matchId,start:iso(m.start_time),fetchedAt:receipt.fetchedAt,
      h2InputsReady:features.inputs!==null,sides});
  }
  return {format:'draft-lab-bo5-archive-v1',event:'DreamLeague 30',series,archiveSha,historyMaps:prior.length,
    historyThrough:new Date(Number(BigInt(prior.map(p=>p.history.completedAtUs).reduce((a,b)=>BigInt(a)>BigInt(b)?a:b))/1000n)).toISOString(),
    independentTest:false,scoringAllowed:false,maps};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [historyDir,out]=process.argv.slice(2);
  assert(historyDir && out);
  const report=await generate(historyDir);
  await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.maps.map(m=>[m.id,m.h2InputsReady,m.sides.flatMap(s=>s.picks).filter(p=>p.onHero>0).length]));
}
