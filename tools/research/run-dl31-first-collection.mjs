import {createDatabase} from '../../packages/db/dist/index.js';
import {collectDl31FirstLeague} from './dl31-first-collection.mjs';

let db;
const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
try {
  const [registrationSha256,operationId,...extra] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !registrationSha256 || !operationId || extra.length) {
    throw Error('usage: run-dl31-first-collection.mjs RECEIPT_SHA OPERATION_UUID');
  }
  db = createDatabase(process.env.DATABASE_URL);
  const result = await collectDl31FirstLeague(db,{registrationSha256,operationId},{signal:controller.signal});
  console.log(JSON.stringify(result));
  if (result.status !== 'archived' || result.validationCode) process.exitCode = 2;
} catch {
  console.error(JSON.stringify({status:'blocked',message:'Проверьте SHA квитанции и UUID операции. Для проверки записи используйте тот же UUID.'}));
  process.exitCode = 1;
} finally {
  process.off('SIGINT',stop);
  process.off('SIGTERM',stop);
  await db?.destroy();
}
