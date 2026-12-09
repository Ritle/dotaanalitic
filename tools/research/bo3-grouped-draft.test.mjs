import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {sha} from './research-inputs.mjs';
import {inspectGroupedDraft} from './bo3-grouped-draft.mjs';

const run=promisify(execFile);
const consumer=new URL('./bo3-grouped-draft.mjs',import.meta.url).href;
const child=[
  'const [url,input]=process.argv.slice(1);',
  'const {scoreSyntheticGroupedDraft}=await import(url);',
  'const {draft,target}=JSON.parse(input);',
  'const result=await scoreSyntheticGroupedDraft(draft,target);',
  'console.log(JSON.stringify(result));',
].join('\n');

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'bo3-grouped-draft-'));
  const tools=join(root,'.tools'), dir=join(tools,'epl-monitor-preparation');
  const files=new Set();
  await mkdir(dir,{recursive:true});
  t.after(async()=>{
    for(const file of files)await unlink(file);
    await rmdir(dir);await rmdir(tools);await rmdir(root);
  });
  const put=async(name,bytes)=>{
    const file=join(dir,name);
    await writeFile(file,bytes);files.add(file);
    return file;
  };
  const makeSide=n=>Array.from({length:5},(_,i)=>({playerId:String(n+i),accountId:String(n+i+100)}));
  const teamA=makeSide(1),teamB=makeSide(6);
  const alt={playerId:'11',accountId:'111'};
  const link={primaryId:'1',primaryAccount:'101',additionalId:'11',additionalAccount:'111',
    confirmedAt:'1970-01-01T00:00:00.001Z'};
  const synthetic=true,historyCutoff='1970-01-01T00:00:00.002Z',evidenceCutoff='1970-01-01T00:00:00.003Z';
  const maps=Array.from({length:6},(_,i)=>({matchId:String(i+1),seriesKey:'synthetic-history-'+i,
    startedAtUs:String(i*20+10),completedAtUs:String(i*20+25),
    teamA:i%2===0?teamA:[alt,...teamA.slice(1)],teamB,isPro:true,teamAWon:i%3===0}));
  const identities=[...teamA,...teamB,alt].map(({accountId,playerId},i)=>({
    externalAccountId:accountId,playerId,provider:'opendota',status:'verified',knownAt:null,eventAt:null,
    fetchedAt:'1970-01-01T00:00:00.001Z',source:'synthetic',observationId:String(i+1),evidenceRef:'synthetic:confirmed',
  }));
  const history={syntheticOnly:synthetic,usage:'future-window-preparation',evidenceCutoff:historyCutoff,identities,maps};
  const historyBytes=gzipSync(JSON.stringify(history)),historySha256=sha(historyBytes);
  const historyName='epl-bo3-history-candidate-'+historySha256+'.json.gz';
  await put(historyName,historyBytes);
  const group={format:'bo3-confirmed-account-groups-v1',status:'audited_draft_not_registered',usage:history.usage,syntheticOnly:synthetic,
    registeredAt:null,slots:[],deployable:false,historySha256,historyMaps:6,historyCutoff,evidenceCutoff,links:[link]};
  const writeGroup=async(value)=>{
    const bytes=JSON.stringify(value),digest=sha(bytes);
    await put('bo3-account-groups-'+digest+'.json',bytes);
    return digest;
  };
  const draft={format:'bo3-grouped-account-window-draft-v1',status:'draft_not_registered',model:'player-history-weighted-elo-bo3-v1',
    syntheticOnly:synthetic,registeredAt:null,slots:[],deployable:false,collectionAllowed:false,forecastAllowed:false,
    historyMaps:6,historySha256,accountGroupManifestSha256:await writeGroup(group)};
  const target={syntheticOnly:synthetic,provider:'synthetic',mapIds:[],seriesKey:'synthetic-target',
    cutoffAtUs:'4000',teamA,teamB};
  const calculate=async(d,t)=>{
    const {stdout}=await run(process.execPath,['--input-type=module','-e',child,consumer,JSON.stringify({draft:d,target:t})],
      {cwd:root,windowsHide:true,timeout:15000});
    return JSON.parse(stdout);
  };
  return {dir,put,draft,target,alt,group,writeGroup,calculate,historyName,history};
}

test('reads separate pinned files end to end and preserves the selected Steam32',async t=>{
  const f=await fixture(t);
  const first=await f.calculate(f.draft,f.target);
  const alternate=await f.calculate(f.draft,{...f.target,teamA:[f.alt,...f.target.teamA.slice(1)]});
  const plain=await f.calculate({...f.draft,accountGroupManifestSha256:await f.writeGroup({...f.group,links:[]})},f.target);
  assert.equal(plain.teamA[0].completedMaps,3);
  assert.equal(plain.candidate,null);
  assert.equal(first.teamA[0].completedMaps,6);
  assert.equal(first.teamA[0].accountId,'101');
  assert.equal(alternate.teamA[0].accountId,'111');
  assert.equal(alternate.candidate,first.candidate);
  assert(Number.isFinite(first.candidate));
});
test('rejects a correctly hashed group manifest for a different history',async t=>{
  const f=await fixture(t);
  const shaOther=await f.writeGroup({...f.group,historySha256:'2'.repeat(64)});
  await assert.rejects(inspectGroupedDraft({...f.draft,accountGroupManifestSha256:shaOther},f.dir),/another history/);
});
test('neither manifest nor history bytes may change under an existing digest',async t=>{
  const f=await fixture(t);
  await f.put(f.historyName,gzipSync(JSON.stringify({...f.history,maps:[]})));
  await assert.rejects(inspectGroupedDraft(f.draft,f.dir),/history bytes differ/);
  await f.put('bo3-account-groups-'+f.draft.accountGroupManifestSha256+'.json',JSON.stringify({...f.group,links:[]}));
  await assert.rejects(inspectGroupedDraft(f.draft,f.dir),/manifest digest mismatch/);
});
test('rejects an unconfirmed selected Steam32 and manifest at the cutoff through the scoring entry',async t=>{
  const f=await fixture(t);
  const wrong={...f.target,teamA:[{playerId:'1',accountId:'199'},...f.target.teamA.slice(1)]};
  await assert.rejects(f.calculate(f.draft,wrong),/unverified selected account/);
  await assert.rejects(f.calculate(f.draft,{...f.target,cutoffAtUs:'3000'}),/manifest after cutoff/);
});
test('rejects slots, release flags and any non-synthetic target in the rehearsal',async t=>{
  const f=await fixture(t);
  await assert.rejects(inspectGroupedDraft({...f.draft,slots:[{fixtureId:'77'}]},f.dir),/real slots forbidden/);
  await assert.rejects(inspectGroupedDraft({...f.draft,forecastAllowed:true},f.dir),/cannot authorize capture/);
  await assert.rejects(f.calculate(f.draft,{...f.target,provider:'pandascore'}),/synthetic draft and target required/);
  const rawSha=await f.writeGroup({...f.group,syntheticOnly:false});
  await assert.rejects(f.calculate({...f.draft,accountGroupManifestSha256:rawSha},f.target),/synthetic group manifest required/);
});
