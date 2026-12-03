import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {pinned,sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const firstPin=['.tools/dl30-round2-starts-audit-r1.json','e442dc4f6e3623cea13d67e0dac7ac369d7c441e111d34ee6f280e3a3af7a80c'];
const secondPin=['.tools/dl30-round2-starts-audit-r2.json','e2e3bda5976838950ccc5919892349ec95dbae387d9492ac5dd9a06d4327db95'];
const inputsPin=['.tools/dl30-round2-input-audit-r2.json','934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'];
function sameIds(a,b) {
  if(a.length!==b.length) return false;
  const sorted=b.toSorted();
  return a.toSorted().every((id,i)=>id===sorted[i]);
}

export function assessClock({meeting,clock,prior,bindings,fetchedAt}) {
  const priorTimes=new Set(prior.flatMap(r=>r.firstMapAt?[evidenceMicros(r.firstMapAt)]:[]));
  const firstAt=clock.firstMapAt===null?null:evidenceMicros(clock.firstMapAt);
  if(priorTimes.size && (priorTimes.size>1 || !priorTimes.has(firstAt))) return {status:'clock_changed'};
  if(firstAt!==null) assert(firstAt<=evidenceMicros(fetchedAt),'first map after receipt');
  const bound=firstAt??evidenceMicros(fetchedAt);
  const selected=clock.teams.map(team=>bindings.filter(r=>r.providerTeamId===team && evidenceMicros(r.recordedAt)<bound)
    .sort((a,b)=>b.revision-a.revision)[0]);
  const roster=selected.map(r=>r?.id??null);
  const evaluated=[meeting.first,meeting.revised].filter(Boolean).find(r=>sameIds(r.bindings,roster));
  const coverage={bindingIds:roster,bindingRecordedAt:selected.map(r=>r?.recordedAt??null),
    playersMeetingMinimum:evaluated?.playersMeetingMinimum??null,minimumMaps:evaluated?.minimumMaps??null,
    reasons:evaluated?.reasons??[]};
  if(firstAt===null) return {...coverage,status:'clock_pending'};
  if(evidenceMicros(meeting.first.at)>=firstAt || selected.some(r=>!r))
    return {...coverage,status:'lineup_not_recorded_before_start'};
  if(!evaluated || selected.some(r=>!r.usable)) return {...coverage,status:'lineup_requires_review'};
  const margin=selected.reduce((min,r)=>{
    const gap=firstAt-evidenceMicros(r.recordedAt);
    return gap<min?gap:min;
  },firstAt-evidenceMicros(meeting.first.at));
  return {...coverage,minimumLeadMs:Number(margin/1000n),
    status:evaluated.status==='ready'?'inputs_ready_before_start':'history_unavailable'};
}

async function load(path) {
  const bytes=await readFile(path);
  return {pin:[path,sha(bytes)],value:JSON.parse(bytes)};
}

function meetingIndex(receipt) {
  assert.equal(receipt.format,'dl30-round2-starts-v1');
  assert.equal(receipt.rows.length,12);
  const map=new Map(receipt.rows.map(r=>[r.id,r]));
  assert.equal(map.size,12);
  return map;
}

async function buildReport(clockPath,bindingPath,earlierPaths=[]) {
  const [first,second,input,recent,bindingFile,...earlier]=await Promise.all([
    pinned(...firstPin),pinned(...secondPin),pinned(...inputsPin),load(clockPath),load(bindingPath),...earlierPaths.map(load)]);
  const latest=recent.value, bindings=bindingFile.value;
  const currentClock=evidenceMicros(latest.fetchedAt);
  assert(currentClock>=evidenceMicros(second.fetchedAt));
  assert(earlier.every(r=>evidenceMicros(r.value.fetchedAt)<currentClock),'prior receipt must precede the current capture');
  assert.equal(new Set(bindings.map(r=>r.id)).size,bindings.length);
  const prior=[first,second,...earlier.map(r=>r.value)].map(meetingIndex);
  const clocks=meetingIndex(latest);
  const rows=input.rows.map(meeting=>{
    const clock=clocks.get(meeting.meeting);
    const previous=prior.map(m=>m.get(meeting.meeting));
    assert(clock && previous.every(Boolean));
    assert(previous.every(r=>sameIds(r.teams,clock.teams) && r.gameId===clock.gameId));
    const original=meeting.first.bindings.map(id=>bindings.find(r=>r.id===id));
    assert(original.every(Boolean) && sameIds(original.map(r=>r.providerTeamId),clock.teams));
    const result=assessClock({meeting,clock,prior:previous,bindings,fetchedAt:latest.fetchedAt});
    return {meeting:meeting.meeting,teams:meeting.teams,scheduledAt:clock.scheduledAt,
      firstMapAt:clock.firstMapAt,gameId:clock.gameId,providerStatus:clock.status,...result};
  });
  const summary=Object.fromEntries([...Map.groupBy(rows,r=>r.status)].map(([key,values])=>[key,values.length]));
  return {format:'dl30-round2-clock-coverage-v1',fetchedAt:latest.fetchedAt,
    inputs:{first:firstPin,second:secondPin,features:inputsPin,clock:recent.pin,bindings:bindingFile.pin,
      ...(earlier.length?{earlier:earlier.map(r=>r.pin)}:{})},summary,rows};
}

async function review(clockPath,bindingPath,output,earlierPaths) {
  const report=await buildReport(clockPath,bindingPath,earlierPaths);
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(report.summary));
  return report;
}

async function verify(path) {
  const saved=await load(path);
  const {clock,bindings,earlier=[]}=saved.value.inputs;
  const rebuilt=await buildReport(clock[0],bindings[0],earlier.map(pin=>pin[0]));
  assert.deepEqual(rebuilt,saved.value,'clock report does not match the saved inputs');
  console.log(saved.pin[1],JSON.stringify(rebuilt.summary));
}

async function capture(directory) {
  await mkdir(directory,{recursive:true});
  const completion=join(directory,'complete.json');
  const complete=await readFile(completion).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(complete) return;
  const earlier=(await readdir(directory)).filter(name=>/^\d{4}-\d{2}-\d{2}T[\d.-]+Z-clocks\.json$/.test(name))
    .sort().map(name=>join(directory,name));
  const stamp=new Date().toISOString().replaceAll(':','-');
  const [clock,bindings,report]=['clocks','bindings','report'].map(name=>join(directory,stamp+'-'+name+'.json'));
  const run=promisify(execFile);
  const node=script=>['--env-file=.env','tools/research/'+script];
  await run(process.execPath,[...node('capture-dl30-round2-starts.mjs'),clock],{windowsHide:true,timeout:60000});
  await run(process.execPath,[...node('export-dl30-round2-bindings.mjs'),bindings,clock,sha(await readFile(clock))],
    {windowsHide:true,timeout:60000});
  const data=await review(clock,bindings,report,earlier);
  if(!data.summary.clock_pending && !data.summary.clock_changed)
    await writeFile(completion,JSON.stringify({report,sha256:sha(await readFile(report))})+'\n',{flag:'wx'});
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,...args]=process.argv.slice(2);
  if(mode==='review' && args.length===3) await review(...args);
  else if(mode==='verify' && args.length===1) await verify(args[0]);
  else if(mode==='capture' && args.length===1 && /^\.tools[/\\][a-z0-9-]+$/.test(args[0])) await capture(args[0]);
  else throw Error('expected review CLOCKS BINDINGS NEW_REPORT, verify REPORT or capture .tools/DIRECTORY');
}
