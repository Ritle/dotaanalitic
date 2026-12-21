import {parseArgs} from 'node:util';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase} from '../../packages/db/dist/index.js';
import {planAccountTransfer} from './account-transfer-plan.mjs';

let local, remote;
try {
  const {values} = parseArgs({options:{owner:{type:'string'},output:{type:'string'}}});
  if (!values.owner || !values.output || !process.env.DATABASE_URL || !process.env.PREPARATION_TARGET_DATABASE_URL)
    throw Error('missing_arguments');
  local = createDatabase(process.env.DATABASE_URL);
  remote = createDatabase(process.env.PREPARATION_TARGET_DATABASE_URL);
  const plan = await planAccountTransfer(local,remote,values.owner);
  const body = JSON.stringify(plan);
  await writeFile(values.output,body,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({accounts:plan.accountCount,proofs:plan.evidence.length,issues:plan.issues.length,
    receiptSchemaPresent:plan.receiptSchemaPresent,sha256:createHash('sha256').update(body).digest('hex')}));
} catch {
  console.error('Не удалось подготовить план. Проверьте подключения, владельца и путь для нового файла.');
  process.exitCode = 1;
} finally {
  await local?.destroy();
  await remote?.destroy();
}
