import {createDatabase} from '../../../../packages/db/dist/index.js';
import {cycle} from './cycle.mjs';

const [name='dota_operations_stage',mode]=process.argv.slice(2);
if(process.argv.length!==2&&!(process.argv.length===4&&/^prep_trial_[a-f0-9]{16}$/.test(name)&&mode==='--preview'))
 throw Error('wrong_database');
const db=createDatabase('postgresql://dota-history-fill@localhost/'+name+
 '?host=/var/run/postgresql&options=-csearch_path%3Dsteam_aliases');
try{
 console.log(JSON.stringify(await cycle(db,{preview:mode==='--preview'})));
}catch(e){
 console.error('steam_lookup_failed',/^[A-Z0-9]{5}$/.test(e.code??'')?e.code:'invalid_data_or_connection');
 process.exitCode=1;
}finally{await db.destroy();}
