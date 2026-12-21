import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {planRoles,evaluateRoles} from './roles.mjs';

// Offline inspection of a private capture. Never write roles or print per-player values.
const [file,expected,...extra]=process.argv.slice(2);
try{
  if(!file||extra.length||!/^[a-f0-9]{64}$/.test(expected??''))throw Error('arguments');
  const bytes=await readFile(file);
  if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('wrong_file');
  const {request,receipt,checkedAt}=JSON.parse(bytes);
  const plan=planRoles(request);
  const result=evaluateRoles(plan,receipt,checkedAt);
  const ranks=plan.targets.flatMap(m=>m.slots.map(s=>s.position));
  const recent=plan.targets.filter(m=>m.slots.every(s=>s.position<=20)).length;
  console.log(JSON.stringify({format:'role-projection-replay-v1',inputSha256:expected,checkedAt,
    maps:plan.targets.length,firstRank:Math.min(...ranks),lastRank:Math.max(...ranks),recent,
    complete:result.complete,usable:result.usable,stable:!!result.proof,provenance:result.provenance},null,2));
}catch{
  console.error('Не удалось проверить источник позиций. Проверьте путь, SHA-256 и состав данных.');
  process.exitCode=1;
}
