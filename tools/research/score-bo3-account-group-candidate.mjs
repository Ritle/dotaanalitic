import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {score} from './bo3-canonical-elo-development.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {groupBo3History} from './bo3-account-groups.mjs';
import {scoreVerifiedBO3Lineups} from './bo3-player-history-contract.mjs';
import {pinned, sha} from './research-inputs.mjs';

// Keep the already registered base scorer separate. Grouping is opt-in in this research path.
export function scoreBo3WithConfirmedAccounts(history, target, links = []) {
  if (!links.length) return score(history,target);
  const grouped = groupBo3History(history,target.cutoffAtUs,links);
  const result = score(grouped.maps,grouped.lineup(target));
  const primaryAccounts = new Map(links.map(l=>[l.primaryId,l.primaryAccount]));
  // The actual Steam32 stays in the snapshot. Normalize only the summation order for the score.
  const orderedInputs = side => side.map(p=>({...p,accountId:primaryAccounts.get(p.playerId) ?? p.accountId}));
  const candidate = scoreVerifiedBO3Lineups(orderedInputs(result.teamA),orderedInputs(result.teamB));
  assert.equal(candidate===null,result.direct===null);
  return {...result,candidate};
}

// For prospective research windows that explicitly pin this manifest.
export async function scoreAccountGroupCandidate(manifestSha, target) {
  const dir = '.tools/epl-monitor-preparation/';
  assert.match(manifestSha, /^[a-f0-9]{64}$/);
  const manifest = await pinned(dir+'bo3-account-groups-'+manifestSha+'.json',manifestSha);
  assert.equal(manifest.format, 'bo3-confirmed-account-groups-v1');
  assert.equal(manifest.usage, 'future-window-preparation');
  assert(evidenceMicros(manifest.evidenceCutoff) < BigInt(target.cutoffAtUs), 'manifest after cutoff');
  assert.match(manifest.historySha256, /^[a-f0-9]{64}$/);
  const bytes = await readFile(dir+'epl-bo3-history-candidate-'+manifest.historySha256+'.json.gz');
  assert.equal(sha(bytes), manifest.historySha256);
  const base = JSON.parse(gunzipSync(bytes));
  assert.equal(base.usage, manifest.usage);
  assert(evidenceMicros(base.evidenceCutoff) <= evidenceMicros(manifest.evidenceCutoff));
  const {owners} = verifiedLinks({evidence:base.identities});
  for (const p of [...target.teamA,...target.teamB]) {
    assert(p.playerId && owners.get(p.accountId) === p.playerId, 'unverified selected account');
  }
  return scoreBo3WithConfirmedAccounts(base.maps,target,manifest.links);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [manifestSha, targetFile, ...extra] = process.argv.slice(2);
  assert(manifestSha && targetFile && !extra.length, 'Expected a manifest SHA-256 and a target JSON file');
  const target = JSON.parse(await readFile(targetFile,'utf8'));
  const {teamA,teamB,reasons} = await scoreAccountGroupCandidate(manifestSha,target);
  const counts = team => team.map(({accountId,playerId,completedMaps})=>({accountId,playerId,completedMaps}));
  console.log(JSON.stringify({manifestSha,teamA:counts(teamA),teamB:counts(teamB),reasons}));
}
