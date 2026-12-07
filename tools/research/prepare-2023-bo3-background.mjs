import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {capture, groupQuery, screenGroups} from './tournament-opening-history.mjs';
import {historyWitness, lineup} from './review-earlier-bo3-history.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {sha} from './research-inputs.mjs';
import {frozenExposures} from './bo3-independent-capacity.mjs';

const [dir, output, mode] = process.argv.slice(2);
assert(dir && output && (!mode || mode === '--capture'));
await mkdir(dir,{recursive:true});
const load = async path => JSON.parse(await readFile(path));
const targetBytes = await readFile('../dotaanalitic/.tools/s3-09-bo3-earlier-elo-input.json');
assert.equal(sha(targetBytes),'1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925');
const source = JSON.parse(targetBytes);
const review = await load('docs/evidence/s3-09-bo3-2023-steam32-history.json');
const targets = review.meetings.filter(m=>m.minimumEarlierWitnesses>=5);
assert.deepEqual(targets.map(t=>t.meetingId),['732526','809343']);
const matches = Map.groupBy(source.metadata.rows,m=>m.series_id);
const slots = Map.groupBy(source.priorSlots.rows,m=>m.match_id);
const openingSlots = Map.groupBy(source.accounts.rows,m=>m.match_id);
const byAccount = Map.groupBy(source.priorHistory.flatMap(x=>x.rows),p=>p.account);
const omittedLeagues = source.leagues.map(l=>l.id);
const native = source.grids.flatMap(g=>[...g.grid.nodes,...g.grid.infos]);
const protectedIds = {maps:new Set([...source.inventory.mapIds,...source.metadata.rows.map(m=>m.match_id),
  ...native.flatMap(n=>n.maps)]),series:new Set([...source.inventory.openDotaSeriesIds,...matches.keys(),
  ...native.map(n=>n.seriesId)])};
const frozen = await frozenExposures();
const shared = await load('.tools/pc1-bo3-admission-exposure-r1.json');
for (const id of [...frozen.mapIds,...shared.inventory.mapIds]) protectedIds.maps.add(id);
for (const id of [...frozen.openDotaSeriesIds,...shared.inventory.openDotaSeriesIds]) protectedIds.series.add(id);
const targetInputs = targets.map(t=>{
  const start = Date.parse(t.cutoff)/1000;
  const [first] = matches.get(t.seriesId).filter(m=>Number(m.start_time)===start);
  const accounts = lineup(openingSlots.get(first.match_id));
  assert(accounts && accounts.length===10);
  const witnesses = accounts.flatMap(account=>(byAccount.get(account)??[]).filter(row=>
    !protectedIds.series.has(row.series_id) && historyWitness(row,{account,start},protectedIds.maps,
      new Set(omittedLeagues),slots.get(row.match_id)??[])));
  return {...t,start,accounts,witnesses};
});
const ids = [...new Set(targetInputs.flatMap(t=>t.witnesses.map(m=>m.series_id)))].sort();
const receipts = [], maps = [];
for (let offset=0;offset<ids.length;offset+=25) {
  const batch = ids.slice(offset,offset+25);
  const receipt = await capture(dir,'group-'+offset,groupQuery(batch),mode==='--capture');
  const rows = JSON.parse(receipt.body).rows;
  assert.deepEqual(new Set(rows.map(r=>r.series_id)),new Set(batch));
  assert(rows.every(r=>r.total===rows.length));
  receipts.push({series:batch,sha256:receipt.sha256,fetchedAt:receipt.fetchedAt});
  maps.push(...rows);
}
const {owners} = verifiedLinks(await load('.tools/bo3-identity-1452.json'));
for (const a of review.accounts) if (!owners.has(a.steam32)) owners.set(a.steam32,'profile:'+a.steam32);
const {accepted,rejected} = screenGroups(maps,{omittedLeagues},protectedIds,owners);
const meetings = targetInputs.map(t=>{
  const relevant = new Set(t.witnesses.map(m=>m.series_id));
  const eligible = accepted.filter(g=>relevant.has(g.series) && g.completedAt<t.start);
  const eligibleIds = new Set(eligible.map(g=>g.series));
  const verified = new Set(eligible.filter(g=>g.verified).map(g=>g.series));
  const members = t.accounts.map(account=>{
    const observed = maps.filter(m=>eligibleIds.has(m.series_id)&&m.slots.some(p=>p.account_id===account));
    return {account, maps:observed.map(m=>m.match_id), verifiedMaps:observed.filter(m=>verified.has(m.series_id)).map(m=>m.match_id)};
  });
  return {meetingId:t.meetingId,cutoff:t.cutoff,eligibleSeries:[...eligibleIds].sort(),members,
    minimumMaps:Math.min(...members.map(p=>p.maps.length)),minimumVerifiedMaps:Math.min(...members.map(p=>p.verifiedMaps.length))};
});
await writeFile(output,JSON.stringify({format:'bo3-2023-background-series-review-v1',targetSha256:sha(targetBytes),
  receipts, uniqueSeries:ids.length, retrievedMaps:maps.length,rejected,meetings,independentSeriesAdmitted:0},null,2)+'\n',{flag:'wx'});
