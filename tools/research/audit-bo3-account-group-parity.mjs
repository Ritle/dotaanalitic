import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {promisify} from 'node:util';

const root=new URL('../../',import.meta.url);
const run=promisify(execFile);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const scorePath='tools/research/bo3-canonical-elo-development.mjs';
const candidatePath='tools/research/score-bo3-account-group-candidate.mjs';
const pins={
  referenceCommit:'bf30e52f00e450baae3accc695cfd78e7eca3779',
  referenceScore:'ed35c18a1ebd48934defd9aef99e6aea3fb3edc15249d410c9b5b9a2156d2a7f',
  worktreeScore:'66d9ff0bd8a5e70689ff28af8adacc87b9f1628e9ed6ae78eb35c3f2509942e2',
  grouping:'2eefce33da3e02eb541a30d596c61edfd6d000cd952b7481ab9e4c6ac2f83295',
  groupedScorer:'e9e6d035e2eb5691e1ffc9ecb6d250de07e4b912ba8662b703023f8a421f0e39',
  rolling:'8ba858256b1fd1f04cac756b897660ef8f45519c5fb56525cc4267c4c5974484',
  weighting:'5615d48cf7cd06ae6275c4c2ef83f6148c4bfb6ab0592de1e85bfa4377b32267',
  v1Elo:'601c4e696d496b04bc8b57fa3c367f34385688a849692f2a8303d32a44709ba3',
  v1Policy:'72d353e52f1ac3ccB553006173e90caf5b0e3015c5557e191a6ab5924ade4cd3'.toLowerCase(),
};
const sources={
  grouping:'tools/research/bo3-account-groups.mjs',groupedScorer:candidatePath,
  rolling:'tools/research/bo3-rolling-core.mjs',weighting:'tools/research/bo3-player-history-contract.mjs',
  v1Elo:'packages/prediction/dist/v1-candidate.js',v1Policy:'packages/prediction/dist/v1-features.js',
};
async function requireSameSources() {
  await Promise.all(Object.entries(sources).map(async ([name,path])=>{
    assert.equal(sha(await readFile(new URL(path,root))),pins[name],'source changed: '+name);
  }));
}
function moduleUrl(bytes,url,overrides=new Map()) {
  const relocated=bytes.toString('utf8').replace(/(\bfrom\s+)(['"])(\.[^'"\r\n]+)\2/g,
    (_,lead,quote,path)=>lead+quote+(overrides.get(path)??new URL(path,url).href)+quote);
  return 'data:text/javascript;base64,'+Buffer.from(relocated).toString('base64');
}
async function loadKernels(){
  await requireSameSources();
  const {stdout:bytes}=await run('git',['show',pins.referenceCommit+':'+scorePath],
    {cwd:root,windowsHide:true,encoding:'buffer',maxBuffer:5*1024*1024});
  assert.equal(sha(bytes),pins.referenceScore,'reference score changed');
  const sourceUrl=new URL(scorePath,root);
  const checkoutBytes=await readFile(sourceUrl);
  const observedBaseSha=sha(checkoutBytes);
  assert(observedBaseSha===pins.worktreeScore||checkoutBytes.toString('utf8').replace(/\r\n/g,'\n')===bytes.toString('utf8'),
    'working base is neither the audited branch nor the reference');
  const referenceUrl=moduleUrl(bytes,sourceUrl);
  const groupedUrl=new URL(candidatePath,root);
  const groupedWithReference=moduleUrl(await readFile(groupedUrl),groupedUrl,
    new Map([['./bo3-canonical-elo-development.mjs',referenceUrl]]));
  const [reference,working,portable]=await Promise.all([
    import(referenceUrl),import(groupedUrl.href),import(groupedWithReference),
  ]);
  assert.equal(typeof reference.score,'function');
  return {reference:reference.score,working:working.scoreBo3WithConfirmedAccounts,
    portable:portable.scoreBo3WithConfirmedAccounts,observedBaseSha};
}

const side=(start,accountBase)=>Array.from({length:5},(_,i)=>({playerId:String(start+i),accountId:String(accountBase+i)}));
const link={primaryId:'1',primaryAccount:'901',additionalId:'11',additionalAccount:'111',
  confirmedAt:'1970-01-01T00:00:00.001Z'};
const alternate={playerId:link.additionalId,accountId:link.additionalAccount};
const a=side(1,901),b=side(6,201);
const target={mapIds:[],seriesKey:'synthetic-future-bo3',cutoffAtUs:'2000000',teamA:a,teamB:b};
const replacement={...target,teamA:[alternate,...a.slice(1)]};
const player=(result,id='1')=>result.teamA.find(p=>p.playerId===id);
function fixtures(size,pattern,seed) {
  return Array.from({length:size},(_,i)=>({
    matchId:String(200+i),seriesKey:'synthetic-history-'+i,
    startedAtUs:String(30000+20*i),completedAtUs:String(30000+20*i+8),
    isPro:true,teamAWon:((i*3+seed*2)%11)<7,
    teamA:pattern==='single'||i%2===0?a:replacement.teamA,teamB:b,
  }));
}
function projection(result,id='1') {
  const found=player(result,id);
  assert(found,'missing synthetic player');
  return {completedMaps:found.completedMaps,rating:found.rating,
    candidate:result.candidate,direct:result.direct,reasons:result.reasons};
}
function rejection(action,message) {
  try { action(); } catch(error) {
    assert.match(error.message,message);
    return error.message;
  }
  assert.fail('expected a rejected link or history');
}
export async function compareBo3AccountGrouping(){
  const {reference,working,portable,observedBaseSha}=await loadKernels();
  let identical=0,eligible=0,unavailable=0;
  for(const size of [0,4,5,6,9,10,12,16]) for(const seed of [0,1,2]) {
    for(const pattern of ['single','alternating']) for(const sideOrder of ['forward','reverse']) {
      const maps=fixtures(size,pattern,seed);
      const h=sideOrder==='forward'?maps:maps.toReversed();
      const input=sideOrder==='forward' ? target : {...target,teamA:target.teamA.toReversed(),teamB:target.teamB.toReversed()};
      const ref=reference(h,input);
      assert.deepEqual(working(h,input),ref,'difference with default disabled grouping');
      assert.deepEqual(working(h,input,[]),ref,'difference with explicit empty link set');
      assert.deepEqual(portable(h,input,[]),ref,'difference when using the pinned base directly');
      identical++;
      if(ref.candidate===null) unavailable++; else eligible++;
    }
  }

  const sparse=fixtures(6,'alternating',1);
  const enough=fixtures(12,'alternating',1);
  const untouched=JSON.stringify({sparse,enough,target,replacement,link});
  const apiResult=working(sparse,target);
  const regular=projection(apiResult),alternateRegular=projection(working(sparse,replacement),'11');
  assert.equal(regular.completedMaps,3);
  assert.equal(alternateRegular.completedMaps,3);
  assert.equal(regular.candidate,null);
  assert.equal(alternateRegular.candidate,null);
  const sparseLinked=working(sparse,target,[link]),altLinked=working(sparse,replacement,[link]);
  assert.deepEqual(portable(sparse,target,[link]),sparseLinked,'grouped scorer depends on dirty base');
  const sparseCombined=projection(sparseLinked);
  assert.equal(sparseCombined.completedMaps,6);
  assert.equal(typeof sparseCombined.candidate,'number');
  assert.deepEqual(projection(altLinked),sparseCombined,'alias should use the same rating and probability');
  assert.equal(player(sparseLinked).accountId,link.primaryAccount);
  assert.equal(player(altLinked).accountId,link.additionalAccount);
  assert.equal(sparseCombined.direct,altLinked.direct);
  const enoughRegular=projection(working(enough,target)),enoughCombined=projection(working(enough,target,[link]));
  assert.equal(enoughRegular.completedMaps,6);
  assert.equal(enoughCombined.completedMaps,12);
  assert.equal(typeof enoughRegular.candidate,'number');
  assert.notEqual(enoughRegular.rating,enoughCombined.rating);
  assert.notEqual(enoughRegular.candidate,enoughCombined.candidate);

  const blockers={
    late:rejection(()=>working(sparse,target,[{...link,confirmedAt:'1970-01-01T00:00:02.001Z'}]),/after forecast cutoff/),
    atCutoff:rejection(()=>working(sparse,target,[{...link,confirmedAt:'1970-01-01T00:00:02.000Z'}]),/after forecast cutoff/),
    duplicate:rejection(()=>working([...sparse,sparse[0]],target,[link]),/overlapping|duplicate/),
    twoSlots:rejection(()=>working(sparse,{...target,teamB:[alternate,...b.slice(1)]},[link]),/same player in two slots/),
    overlap:rejection(()=>working([sparse[0],{...sparse[1],startedAtUs:'30005'}],target,[link]),/overlapping/),
    explicitMismatch:rejection(()=>working(sparse,{...target,teamA:[{...alternate,playerId:'31'},...a.slice(1)]},[link]),/evidence disagree/),
  };

  for (const [i,selected] of [[0,target],[1,replacement]]) {
    const unspecified={...selected.teamA[0],accountId:'199'};
    blockers['unlistedSelectedSteam32'+i]=rejection(()=>working(sparse,{...selected,
      teamA:[unspecified,...selected.teamA.slice(1)]},[link]),/unconfirmed Steam32/);
    const unlistedHistory=sparse.map((m,j)=>j===i?{...m,teamA:[unspecified,...m.teamA.slice(1)]}:m);
    blockers['unlistedHistorySteam32'+i]=rejection(()=>working(unlistedHistory,target,[link]),/unconfirmed Steam32/);
  }
  assert.equal(JSON.stringify({sparse,enough,target,replacement,link}),untouched,'scoring mutated an input');

  await requireSameSources();
  assert.equal(sha(await readFile(new URL(scorePath,root))),observedBaseSha,'working base changed during audit');
  return {format:'bo3-account-grouping-parity-synthetic-v2',syntheticOnly:true,deployable:false,
    independentEvaluation:false,inputs:{...pins,observedBaseSha},disabled:{identical,eligible,unavailable},
    linked:{splitHistoryBefore:{primary:regular,alternate:alternateRegular},after:sparseCombined,
      preservesSelectedSteam32:true,aliasScoreIdentical:true,alreadyEligible:{before:enoughRegular,after:enoughCombined}},
    rejected:blockers,finding:{code:'UNLISTED_STEAM32_REJECTED',selectedSlots:2,historySlots:2,
      scope:'synthetic_research_path_not_provider_capture'},
    recommendation:'retain_registered_reference_and_validate_grouping_in_separate_future_window'};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  assert.equal(process.argv.length,2,'this audit uses no external match inputs');
  const report=await compareBo3AccountGrouping();
  const json=JSON.stringify(report,null,2)+'\n';
  const digest=sha(json);
  const path=new URL('.tools/epl-monitor-preparation/bo3-grouping-parity-synthetic-'+digest+'.json',root);
  try{await writeFile(path,json,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
  assert.equal(await readFile(path,'utf8'),json);
  console.log(JSON.stringify({report:path.pathname,sha256:digest,disabled:report.disabled,split:report.linked.splitHistoryBefore,
    grouped:report.linked.after,alreadyEligible:report.linked.alreadyEligible,rejected:Object.keys(report.rejected).length,finding:report.finding}));
}
