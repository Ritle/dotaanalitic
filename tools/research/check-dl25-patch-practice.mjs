import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pinned} from './research-inputs.mjs';
import {archiveRows} from './bo3-practice-archive.mjs';
import {mapAccounts} from './bo3-patch-practice.mjs';
import {patchReceipt} from './bo3-patch-practice-wallachia.mjs';

const [root,mode] = process.argv.slice(2);
assert(['capture','verify'].includes(mode));
const initial = await pinned('docs/evidence/s3-09-bo3-patch-practice.json',
  'bff8faf08b5d8223227e982a8d83436bddd112f6076a1c7241768b8f79a78e94');
const panel = await pinned('docs/evidence/s3-09-bo3-738-map-versions.json',
  '93644ba4c579cd53ec5b530e280b982b207f692f6d0e084132cd131aae68b62b');
const rows = initial.rows.filter(r => r.league === '17765');
const used = new Set(initial.maps.map(m => m.id));
const from = Date.parse(panel.publicationUtc) / 1000;
const lastCutoff = new Map();
for (const row of rows) {
  for (const {accountId} of [...row.teamA,...row.teamB]) {
    const cutoff = Date.parse(row.cutoffUtc) / 1000;
    lastCutoff.set(accountId,Math.max(cutoff,lastCutoff.get(accountId) ?? 0));
  }
}
const archive = await archiveRows(root, r => !used.has(r.match_id) && r.start_time >= from &&
  r.lobby_type === 1 && ['professional','premium'].includes(r.tier) &&
  r.slots.some(([,id]) => r.start_time + r.duration < (lastCutoff.get(id) ?? 0)));
const candidates = [...archive.values()].sort((a,b) => a.match_id.localeCompare(b.match_id));
const dir = join(root,'dl25-extra-practice');
if (mode === 'capture') await mkdir(dir,{recursive:true});
const maps = [];
for (let offset = 0; offset < candidates.length; offset += 4) {
  const batch = candidates.slice(offset,offset+4);
  const fields = batch.map(({match_id:id}) => {
    assert(/^[1-9]\d*$/.test(id));
    return 'm'+id+': match(id:'+id+') { id leagueId seriesId startDateTime durationSeconds gameVersionId }';
  });
  const receipt = await patchReceipt(dir,'query Dl25ExtraPractice { '+fields.join(' ')+' }', mode === 'capture');
  const {data} = JSON.parse(receipt.body);
  for (const r of batch) {
    const m = data['m'+r.match_id];
    assert.equal(String(m.id),r.match_id);
    assert.equal(String(m.seriesId),r.series_id);
    assert.equal(String(m.leagueId),r.leagueid);
    assert.equal(m.startDateTime,r.start_time);
    assert.equal(m.durationSeconds,r.duration);
    assert(Number.isInteger(m.gameVersionId));
    maps.push({id:r.match_id,series:r.series_id,league:r.leagueid,start:r.start_time,end:r.start_time+r.duration,
      versionId:m.gameVersionId,accounts:mapAccounts(r),sourceSha256:receipt.sha256});
  }
}
assert.equal(maps.length,24);
const extended = rows.map(r => {
  const prior = maps.filter(m => m.series !== r.series && m.end < Date.parse(r.cutoffUtc)/1000 && m.versionId === r.versionId);
  const extend = team => team.map(({accountId,maps:previous}) =>
    ({accountId,previous,maps:previous + prior.filter(m => m.accounts.includes(accountId)).length}));
  const teamA = extend(r.teamA), teamB = extend(r.teamB);
  const minimum = Math.min(...[...teamA,...teamB].map(p => p.maps));
  return {series:r.series, firstMap:r.firstMap, cutoffUtc:r.cutoffUtc, previousMinimum:r.minimum, minimum,
    teamA,teamB, probability:r.probability, teamAWon:r.teamAWon};
});
const file = 'docs/evidence/s3-09-bo3-dl25-extra-practice.json';
const bytes = JSON.stringify({scope:'observed practice expanded, unchanged fixed development scores',
  archiveWindowStartUtc:panel.publicationUtc, addedMaps:maps, rows:extended},null,2)+'\n';
if (mode === 'verify') assert.equal(await readFile(file,'utf8'), bytes);
else await writeFile(file,bytes,{flag:'wx'});
console.log('additional maps',maps.length,'series',extended.length,'zero before/after',
  rows.filter(r=>r.minimum===0).length,extended.filter(r=>r.minimum===0).length);
