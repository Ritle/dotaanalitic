import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {planRoles,evaluateRoles,planRecentRoleCheck,evaluateRecentBatches} from './roles.mjs';

// Offline inspection of a private capture. Never write roles or print per-player values.
const [file,expected,...extra]=process.argv.slice(2);
try{
  if(!file||extra.length||!/^[a-f0-9]{64}$/.test(expected??''))throw Error('arguments');
  const bytes=await readFile(file);
  if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('wrong_file');
  const {request,receipt,batches,receipts,checkedAt}=JSON.parse(bytes);
  const diagnostic=request.purpose==='diagnostic_only';
  const plan=diagnostic?planRecentRoleCheck(request):planRoles(request);
  const result=diagnostic?evaluateRecentBatches(plan,batches,receipts,checkedAt):evaluateRoles(plan,receipt,checkedAt);
  const ranks=plan.targets.flatMap(m=>m.slots.map(s=>s.position));
  const recent=plan.targets.filter(m=>m.slots.every(s=>s.position<=20)).length;
  const summary=diagnostic?{
    format:'recent-role-diagnostic-v1',series:request.seriesIds.length,
    registryCheckedAt:request.registry.checkedAt,revisions:request.registry.revisions,
    revisionsSha:request.registry.revisionsSha,claimsInstalled:request.registry.claims!==null,
    monitorCheckedAt:request.monitorCheckedAt,monitorMeetings:request.observations.length,
    providerRecentRows:receipts.flatMap(r=>JSON.parse(r.rawBody).rows).filter(r=>r.recent).length,
    conflicts:result.counts.filter(c=>c.filter(n=>n>0).length>1).length,
    eligibleForTrial:false
  }:{format:'role-projection-replay-v1'};
  console.log(JSON.stringify({...summary,inputSha256:expected,checkedAt,
    maps:plan.targets.length,firstRank:Math.min(...ranks),lastRank:Math.max(...ranks),recent,
    complete:result.complete,usable:result.usable,stable:result.stable??!!result.proof,provenance:result.provenance},null,2));
}catch{
  console.error('Не удалось проверить источник позиций. Проверьте путь, SHA-256 и состав данных.');
  process.exitCode=1;
}
