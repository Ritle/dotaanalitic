import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyMigrationOrder } from '../../scripts/lib/migration-order.mjs';
import pairs from '../golden/parallel-migrations-078-083.sha256.json' with { type: 'json' };

const prefix = Array.from({length:77}, (_,i)=>({filename:String(i+1).padStart(3,'0')+'_base.sql',checksum:'fixture'}));
const known = Object.entries(pairs).map(([filename,checksum])=>({filename,checksum}));
test('allows each archived branch and their twelve original files together', () => {
  for (const subset of [known,known.filter((_,i)=>i%2===0),known.filter((_,i)=>i%2===1)]) {
    verifyMigrationOrder([...prefix,...subset]);
  }
});
test('rejects edits, new collisions, duplicates and gaps', () => {
  for (const tail of [[{...known[0],checksum:'changed'}],[known[0],{filename:'078_other.sql',checksum:'other'}],
    [known[0],known[0]],[known[2]]]) {
    assert.throws(()=>verifyMigrationOrder([...prefix,...tail]));
  }
});
