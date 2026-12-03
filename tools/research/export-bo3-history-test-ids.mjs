import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {sha} from './bo3-premier-details.mjs';

const [output] = process.argv.slice(2);
assert(output && process.argv.length === 3,'expected a new output file');
const snapshot = await readSnapshot(process.env.DATABASE_URL,async db => {
  const {rows:[{at}]} = await db.query('SELECT transaction_timestamp() AS at');
  const {rows} = await db.query(`
    SELECT DISTINCT t.match_id::text AS "mapId", s.provider_series_id AS "seriesId"
    FROM training_dataset_maps t
    JOIN matches m ON m.id=t.match_id
    LEFT JOIN series s ON s.id=m.series_id AND s.provider='opendota'
    WHERE t.split='test' ORDER BY "mapId", "seriesId"`);
  return {format:'bo3-local-test-ids-v1',observedAt:at,rows};
});
const body = JSON.stringify(snapshot,null,2)+'\n';
await writeFile(output,body,{flag:'wx'});
console.log(snapshot.rows.length,sha(body));
