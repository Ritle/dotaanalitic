import {sql} from '../../../packages/db/dist/index.js';
import {CatalogIdSchema} from '../../../packages/contracts/dist/index.js';
import {withOperations} from '../../../apps/api/dist/modules/lineup-sync/transport.js';

const [id,expected,end,...extra]=process.argv.slice(2);
try{
  const until=end==='off'?null:new Date(end);
  if(extra.length||!CatalogIdSchema.safeParse(id).success||!/^(0|[1-9]\d{0,8})$/.test(expected??'')||
    (until&&(!Number.isFinite(until.getTime())||until.toISOString()!==end)))throw Error('usage');
  const result=await withOperations(process.env.RESEARCH_DATABASE_URL,process.env.LINEUP_SYNC_SSH_DIR,db=>
    db.transaction().execute(async tx=>{
      const [pin]=(await sql`SELECT revision,until_at FROM preparation_authority.latest_pins WHERE stage=${id}`.execute(tx)).rows;
      if((pin?.revision??0)!==Number(expected))throw Error('pin_revision_changed');
      if((pin?.until_at?.toISOString()??null)===(until?.toISOString()??null))return {status:'unchanged',stage:id,revision:Number(expected)};
      await sql`INSERT INTO preparation_authority.stage_pins(stage,revision,until_at)
        VALUES(${id},${Number(expected)+1},${until})`.execute(tx);
      return {status:'saved',stage:id,revision:Number(expected)+1,until};
    }));
  console.log(JSON.stringify(result));
}catch(e){
  if(e.message==='usage')console.error('Укажите ID стадии PandaScore, текущую ревизию и дату UTC с миллисекундами либо off.');
  else if(e.message==='pin_revision_changed'||e.code==='23505')console.error('Наблюдение изменилось. Проверьте текущую ревизию в status.mjs.');
  else if(e.message==='pin_limit')console.error('Уже включены 20 стадий.');
  else if(e.code==='23514')console.error('Укажите срок в будущем в пределах 30 суток.');
  else console.error('Не удалось сохранить наблюдение за стадией.');
  process.exitCode=1;
}
