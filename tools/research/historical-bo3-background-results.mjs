import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {capture} from './tournament-opening-history.mjs';
import {pinned, sha} from './research-inputs.mjs';

const manifestSha = '142a46cb62166449a47828d23dbe05d4fc2b8c3190f80b5500ef2c02fa257c0b';

export function matchResult(row, expected, fetchedAt) {
  if (typeof row.radiant_win !== 'boolean') return null;
  assert(expected && row.series === expected.seriesId && row.league === expected.leagueId &&
    row.radiant === expected.radiant && row.dire === expected.dire &&
    row.start_time === expected.start && row.duration === expected.end-expected.start, 'map evidence changed');
  assert(Number.isFinite(Date.parse(fetchedAt)) && Date.parse(fetchedAt) >= expected.end*1000);
  return {radiantWon:row.radiant_win, observedAt:fetchedAt};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, manifest, directory, output, ...extra] = process.argv.slice(2);
  assert(['collect','replay'].includes(action) && output && !extra.length);
  const {backgroundMaps} = await pinned(manifest,manifestSha);
  const ids = Object.keys(backgroundMaps).sort();
  assert(ids.every(id => /^[1-9]\d*$/.test(id)));
  if (action === 'collect') await mkdir(directory,{recursive:true});
  const outcomes = {}, receipts = [];
  for (let offset=0; offset<ids.length; offset+=200) {
    const batch = ids.slice(offset,offset+200);
    const query = 'SELECT match_id::text AS map,series_id::text AS series,leagueid::text AS league,'+
      'radiant_team_id::text AS radiant,dire_team_id::text AS dire,start_time,duration,radiant_win '+
      'FROM matches WHERE match_id IN ('+batch.join(',')+') ORDER BY match_id';
    const receipt = await capture(directory,'results-'+offset,query,action === 'collect');
    const rows = JSON.parse(receipt.body).rows;
    assert.equal(new Set(rows.map(r => r.map)).size,rows.length);
    for (const row of rows) {
      assert(batch.includes(row.map),'unexpected result ID');
      const verified = matchResult(row,backgroundMaps[row.map],receipt.fetchedAt);
      if (verified) outcomes[row.map] = {...verified,bodySha256:receipt.sha256};
    }
    receipts.push({page:'results-'+offset+'.json', sha256:receipt.sha256, fetchedAt:receipt.fetchedAt,
      requested:batch.length, returned:rows.length});
  }
  const bytes = JSON.stringify({manifestSha, receipts, outcomes})+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log({maps:ids.length, verified:Object.keys(outcomes).length, sha256:sha(bytes)});
}
