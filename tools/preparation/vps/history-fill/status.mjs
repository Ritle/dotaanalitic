import {createDatabase,sql} from '../../../../packages/db/dist/index.js';

let db;
try{
  const url=new URL(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL);
  if(url.pathname!=='/dota_descriptive_history')throw Error('wrong_archive');
  db=createDatabase(url.href);
  const [last]=(await sql`SELECT checked_at,summary,checked_at<now()-interval '35 minutes' AS stale
    FROM history_gap_cycles ORDER BY checked_at DESC LIMIT 1`.execute(db)).rows;
  console.log(JSON.stringify({format:'preparation-history-fill-status-v1',last: last??null}));
}catch(error){
  console.error('Нет доступа к сводке дозагрузки истории.',/^[A-Z0-9_]{5,24}$/.test(error.code??'')?error.code:'unavailable');
  process.exitCode=1;
}finally{await db?.destroy();}
