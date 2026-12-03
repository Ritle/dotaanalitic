import assert from 'node:assert/strict';
import test from 'node:test';
import {transfer} from '../../tools/research/bootstrap-operational-copy.mjs';

function connection(name, role, occupied=false) {
  const statements=[];
  return {statements, async query(sql) {
    statements.push(sql);
    if (sql.startsWith('SELECT current_database')) return {rows:[{name,role}]};
    if (sql.startsWith('SELECT 1 FROM')) return {rowCount:occupied?1:0};
    return {rows:[]};
  }};
}
for (const [label,name,role,occupied,message] of [
  ['ordinary database','dota_registry','dota_operations_loader',false,/isolated operational destination/],
  ['operator','dota_operations_stage','dota_registry_pc1',false,/dota_operations_loader/],
  ['occupied copy','dota_operations_stage','dota_operations_loader',true,/bootstrap requires empty/]
]) {
  test('bootstrap refuses '+label,async()=>{
    const source=connection('dota_analytics','owner');
    const dest=connection(name,role,occupied);
    await assert.rejects(transfer(source,dest,'bootstrap'),message);
    assert.equal(source.statements.at(-1),'ROLLBACK');
    assert.equal(dest.statements.at(-1),'ROLLBACK');
    assert(!dest.statements.some(sql=>/^(INSERT|ALTER)/.test(sql)));
  });
}

test('verification detects a microsecond difference with the same row count',async()=>{
  function withAuthor(db,createdAt) {
    const query=db.query.bind(db);
    let pending=false;
    db.query=async sql=>{
      if (sql.startsWith('DECLARE copy_rows')) pending=true;
      if (sql.startsWith('FETCH')) {
        const rows=pending?[{body:JSON.stringify({created_at:createdAt})}]:[];
        pending=false;
        return {rows};
      }
      return query(sql);
    };
    return db;
  }
  const source=withAuthor(connection('dota_analytics','owner'),'2026-12-03T22:42:38.795285Z');
  const dest=withAuthor(connection('dota_operations_stage','dota_registry_pc1'),'2026-12-03T22:42:38.795284Z');
  await assert.rejects(transfer(source,dest,'verify'),/copy mismatch in app_users/);
  assert.equal(dest.statements.at(-1),'ROLLBACK');
  assert(!dest.statements.some(sql=>/^(LOCK|INSERT|ALTER)/.test(sql)));
});
