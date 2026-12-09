import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {lineup} from './review-earlier-bo3-history.mjs';
import {completeSeries} from './series-five-history.mjs';
import {pinned,sha} from './research-inputs.mjs';
import {trialDatabase} from './trial-kuala-background-identities.mjs';

const DIR='.tools/epl-monitor-preparation/';
const inputs={
  audit:[DIR+'kuala-20261210-qualifier-history.json','091d647d87efa4d36aea4e7515ba5c2fad90f0676bca4a50e7414801ab9acac3'],
  metadata:[DIR+'kuala-20261210-15689-opendota.json','aa36d43f7876a5b223975846f182507bbf79f9963b13690699fe86b850963ed0'],
  valve:[DIR+'kuala-20261210-15689-valve.json','dee5988c2e082aba96c19fbde6139f673663cdd1bac8128f25ca6af984151118'],
  open:[DIR+'kuala-20261210-background-results-opendota.json','e229787667a2ba8a6472ed6c8ce97d9ee35972feffe4895715ac8dfdc2089d62'],
  stratz1:[DIR+'kuala-20261210-background-results-stratz-0.json','41c55f735b212bfd0bf0483c998088ee2e09738fa0ccb315d1e637125407370c'],
  stratz2:[DIR+'kuala-20261210-background-results-stratz-4.json','6f47f6828cf0cbe65cfbfc5f53c1715119504aab73dd9e865a03f179ec27860d'],
  identities:[DIR+'kuala-20261210-background-identities.json','95fa0dec203d8b3219ce89cb54e4ee88b8f3eb4d3dbd1768d0d44ca1fa413f2c']
};
const databases=['dota_analytics_current','pc2_epl_playin_bo3'];
const id=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v);
const sort=v=>[...v].sort();
const micros=s=>String(BigInt(s)*1000000n);
const date=s=>new Date(s*1000).toISOString();
const nativeFields=['match_id','series_id','leagueid','series_type','start_time','duration',
  'radiant_team_id','dire_team_id','tier'];
const stratzFields='id seriesId leagueId startDateTime durationSeconds radiantTeamId direTeamId didRadiantWin players { playerSlot steamAccountId isRadiant }';
const queryOpen=ids=>'SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.series_type,m.start_time,m.duration,'+
  'm.radiant_team_id::text,m.dire_team_id::text,m.lobby_type,m.radiant_win,l.tier '+
  'FROM matches m JOIN leagues l ON l.leagueid=m.leagueid '+
  'WHERE m.match_id IN ('+ids.join(',')+') ORDER BY m.match_id';
const queryStratz=ids=>'query KualaBackground { '+ids.map(id=>'m'+id+': match(id:'+id+') { '+stratzFields+' }').join(' ')+' }';

export function verifyMap(meta,open,stratz,receiptTimes) {
  assert(meta&&open&&stratz&&nativeFields.every(k=>open[k]===meta[k]),'OpenDota map facts differ from pinned metadata');
  const positive=v=>Number.isSafeInteger(v)&&v>0;
  assert([meta.start_time,meta.duration].every(positive) && [meta.radiant_team_id,meta.dire_team_id].every(id)&&
    meta.radiant_team_id!==meta.dire_team_id&&['professional','premium'].includes(meta.tier)&&open.lobby_type===1,'unverified pro map');
  assert(String(stratz.id)===meta.match_id && String(stratz.seriesId)===meta.series_id && String(stratz.leagueId)===meta.leagueid &&
    String(stratz.radiantTeamId)===meta.radiant_team_id && String(stratz.direTeamId)===meta.dire_team_id &&
    stratz.startDateTime===meta.start_time && stratz.durationSeconds===meta.duration,'STRATZ map facts differ from pinned metadata');
  assert(typeof open.radiant_win==='boolean'&&open.radiant_win===stratz.didRadiantWin,'provider map results disagree');
  const ordered=lineup(meta.slots);
  const reported=lineup(stratz.players.map(x=>{
    assert(x.isRadiant===(x.playerSlot<128),'STRATZ side disagrees with native slot');
    return {player_slot:x.playerSlot,account_id:String(x.steamAccountId)};
  }));
  assert(ordered&&ordered.every(a=>BigInt(a)<4294967295n),'unverified native slots');
  assert.deepEqual(reported,ordered,'provider participant slots disagree');
  const end=meta.start_time+meta.duration;
  assert(receiptTimes.length===2&&receiptTimes.every(t=>Number.isFinite(Date.parse(t))&&Date.parse(t)>=end*1000),
    'receipt predates map completion');
  return {id:meta.match_id,start:micros(meta.start_time),end:micros(end),radiant:meta.radiant_team_id,dire:meta.dire_team_id,
    radiantWon:open.radiant_win,teamA:ordered.slice(0,5),teamB:ordered.slice(5)};
}

export function assignSeriesIdentity(maps,owners) {
  const unknown=new Set(), duplicates=[];
  const outputs=maps.map(m=>{
    const side=xs=>xs.map(accountId=>{
      if(!owners.has(accountId))unknown.add(accountId);
      return {accountId,playerId:owners.get(accountId)??null};
    });
    const teamA=side(m.teamA),teamB=side(m.teamB);
    const ids=[...teamA,...teamB].flatMap(x=>x.playerId?[x.playerId]:[]);
    if(new Set(ids).size!==ids.length)duplicates.push(m.id);
    return {matchId:m.id,teamA,teamB};
  });
  return {maps:outputs,unknownAccounts:sort(unknown),duplicateCanonicalMapIds:sort(duplicates),
    canonicalComplete:unknown.size===0&&duplicates.length===0};
}

function body(receipt,provider,endpoint,query,ids) {
  assert(receipt.provider===provider&&receipt.endpoint===endpoint&&receipt.query===query&&
    receipt.bodySha256===sha(receipt.body),'unexpected provider receipt');
  assert.deepEqual(sort(receipt.requestedMapIds),sort(ids),'receipt scope changed');
  const parsed=JSON.parse(receipt.body);
  assert(!parsed.err&&!parsed.errors,'provider errors');
  return parsed;
}
function index(rows,key,ids){
  const m=new Map(rows.map(x=>[key(x),x]));
  assert(m.size===rows.length&&m.size===ids.length&&ids.every(id=>m.has(id)),'missing or unexpected map result');
  return m;
}

const confirmedTrialAccounts=new Map([['102644565','iceice'],['140613225','Cty']]);
export function mergeTrialOwnership(original, trial, scope) {
  assert(trial.format==='bo3-kuala-isolated-identity-trial-v1'&&trial.database===trialDatabase&&
    trial.sourceDatabase===databases[0]&&trial.workingDatabaseWrites===0&&
    trial.sourceScopeUnchanged===true&&trial.eplScopeUnchanged===true&&trial.targetOutcomesRead===false&&
    trial.activationAllowed===false,'invalid isolated identity proof');
  assert.equal(trial.inputs.identities,inputs.identities[1],'trial uses a different original snapshot');
  assert.equal(trial.inputs.priorDraft,'73a7aa5e06916f594df2efab44b8f335d11b8358869e146e0d5dd1acf60a337b');
  assert.deepEqual(sort(trial.approvedAccounts),sort(confirmedTrialAccounts.keys()),'unexpected trial account scope');
  assert.deepEqual(sort(trial.applied.map(r=>r.account)),sort(confirmedTrialAccounts.keys()));
  const found=index(trial.rows,r=>r.account,scope);
  const owners=new Map(original);
  for(const [account, row] of found){
    assert(row.status==='verified'&&id(row.playerId)&&row.observationIds.length,'trial identity unreadable');
    if(!confirmedTrialAccounts.has(account)){
      assert.equal(original.get(account),row.playerId,'unrelated identity changed in trial');
      continue;
    }
    const proof=trial.applied.find(r=>r.account===account);
    assert(!original.has(account)&&proof.playerId===row.playerId&&proof.alias===confirmedTrialAccounts.get(account)&&
      proof.idempotent===true&&row.observationIds.some(x=>x.startsWith('proof:')),'trial proof mismatch');
    owners.set(account,row.playerId);
  }
  assert.equal(new Set(owners.values()).size,scope.length,'trial introduces a duplicate canonical player');
  return owners;
}

async function prepare(output, trialInput){
  const {audit,metadata,valve,open,stratz1,stratz2,identities}=Object.fromEntries(
    await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  const ids=audit.series.flatMap(s=>s.maps.map(m=>m.matchId));
  assert(ids.length===7&&new Set(ids).size===ids.length&&ids.every(id),'unexpected August scope');
  assert(audit.series.every(s=>s.reasons.length===0&&s.countableEarlierParticipationMaps===s.maps.length));
  const openData=body(open,'opendota','https://api.opendota.com/api/explorer',queryOpen(ids),ids);
  assert.equal(openData.rowCount,ids.length);
  const openMaps=index(openData.rows,r=>r.match_id,ids);
  const stratzMaps=new Map();
  for(const [rs,chunk] of [[stratz1,ids.slice(0,4)],[stratz2,ids.slice(4)]]){
    const x=body(rs,'stratz','https://api.stratz.com/graphql',queryStratz(chunk),chunk);
    const values=Object.values(x.data);
    for(const [key,r] of index(values,m=>String(m?.id),chunk))stratzMaps.set(key,{row:r,receipt:rs});
  }
  const meta=index(metadata.rows,r=>r.match_id,ids);
  const accounts=sort(new Set(metadata.rows.flatMap(m=>m.slots.map(p=>p.account_id))));
  assert.deepEqual(accounts,identities.scope);
  assert.equal(identities.inputSha256,inputs.metadata[1]);
  assert.deepEqual(Object.keys(identities.sources),databases);
  const evidence=databases.map(d=>index(identities.sources[d].rows,r=>r.account,accounts));
  let owners=new Map(accounts.flatMap(a=>{
    const [x,y]=evidence.map(m=>m.get(a));
    return x.status==='verified'&&y.status==='verified'&&id(x.playerId)&&x.playerId===y.playerId&&
      x.observationIds.length&&y.observationIds.length?[[a,x.playerId]]:[];
  }));
  const trial=trialInput?await pinned(...trialInput):null;
  if(trial)owners=mergeTrialOwnership(owners,trial,accounts);
  const cutoff=Math.min(...audit.cutoffs.map(r=>Date.parse(r.cutoff)/1000));
  const reports=[], verifiedBackground=[], canonicalMaps=[];
  for(const entry of audit.series){
    const v=valve.series.find(s=>s.seriesId===entry.seriesId);
    assert(v);
    const maps=entry.maps.map(m=>{
      const s=stratzMaps.get(m.matchId);
      const x=verifyMap(meta.get(m.matchId),openMaps.get(m.matchId),s.row,[open.fetchedAt,s.receipt.fetchedAt]);
      assert(x.start===micros(m.startedAt)&&x.end===micros(m.completedAt));
      return {...x,sources:{opendota:{fetchedAt:open.fetchedAt,bodySha256:open.bodySha256},
        stratz:{fetchedAt:s.receipt.fetchedAt,bodySha256:s.receipt.bodySha256}}};
    });
    const terminal=completeSeries({id:entry.seriesId,league:audit.leagueId,start:v.startedAt,
      teams:v.teamIds,maps:v.mapIds},entry.bestOf,maps);
    assert(terminal&&terminal.end===micros(entry.completedAt)&&entry.completedAt<cutoff,'nonterminal or late history series');
    const slots=assignSeriesIdentity(maps,owners);
    for(const [i,m] of maps.entries()){
      const {teamA,teamB}=slots.maps[i];
      const row={matchId:m.id,leagueId:audit.leagueId,seriesKey:'opendota:'+entry.seriesId,
        startedAtUs:m.start,completedAtUs:m.end,seriesCompletedAtUs:terminal.end,
        eventAt:date(Number(BigInt(m.end)/1000000n)),knownAt:null,
        isPro:true,teamAWon:m.radiantWon,teamA,teamB,
        providerTeams:{radiant:m.radiant,dire:m.dire},sourceReceipts:m.sources};
      verifiedBackground.push(row);
      if(slots.canonicalComplete)canonicalMaps.push(row);
    }
    reports.push({seriesId:entry.seriesId,bestOf:entry.bestOf,outcomesVerified:maps.length,
      verifiedTerminal:true,canonicalComplete:slots.canonicalComplete,unknownAccounts:slots.unknownAccounts,
      duplicateCanonicalMapIds:slots.duplicateCanonicalMapIds});
  }
  const credited=xs=>xs.filter(m=>[...m.teamA,...m.teamB].some(p=>p.accountId===audit.account)).length;
  const report={format:'bo3-kuala-background-elo-draft-v1',status:'isolated_research_input_not_registered',
    inputs:{...Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),...(trial?{isolatedIdentityTrial:trialInput[1]}:{})},
    ...(trial?{identityBasis:'isolated_current_account_proofs',identityTrialDatabase:trial.database}:{}),
    targetCutoffs:audit.cutoffs,historyUse:'conditional_background_only',
    historyOutcomeAvailability:'receipt_observation_not_proof_of_availability_in_2023',
    summary:{verifiedMaps:verifiedBackground.length,canonicalMaps:canonicalMaps.length,
      account:audit.account,verifiedAccountMaps:credited(verifiedBackground),canonicalAccountMaps:credited(canonicalMaps),
      minimum:audit.minimumPerPlayer,resolvedAccounts:owners.size,uniqueAccounts:accounts.length},
    series:reports,verifiedBackground,canonicalMaps,
    independentlyAdmitted:0,targetOutcomesRead:false,forecastingPerformed:false,eloUpdated:false,registrationPerformed:false,
    workingDatabaseWrites:0,activationAllowed:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),summary:report.summary,series:reports}));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [output,trialPath,trialDigest,...more]=process.argv.slice(2);
  assert(output&&!more.length&&((!trialPath&&!trialDigest)||(trialPath&&/^[a-f0-9]{64}$/.test(trialDigest??''))),
    'expected a new local draft filename, optionally followed by trial file and SHA-256');
  await prepare(output,trialPath?[trialPath,trialDigest]:null);
}
