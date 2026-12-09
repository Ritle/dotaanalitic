import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {createDatabase, IdentityProvisioner, OutcomeVerifier, readAccountEvidence, resolveIdentity, sql} from '../../packages/db/dist/index.js';
import {IngestionService} from '../../packages/ingestion/dist/index.js';
import {historyAccountReviews} from '../../packages/ingestion/dist/history-enrichment.js';
import {prepareCurrentProfile} from '../../packages/ingestion/dist/opendota/current-profile.js';
import {pinned, sha} from './research-inputs.mjs';

const dir = '.tools/epl-monitor-preparation/';
const packet = (prefix, digest) => pinned(dir + prefix + digest + '.json', digest);
const reviewedAt = '2026-12-09T00:26:02.017Z';
const reviewSha = '0bade9fa117a32aa7a2d30593514dd76b7da67f225dc4b8e34b0f955d93a62a1';
const registrySha = '0fc0bcfec5c3e77cf1ead61226105ce7dfc8533aad346707f5ebb743a9abc2a9';
const profiles = {
  '11550182':'2356b7c7e758317528f0821b18afc554d71faab0c0b871a7ef95030ff10f8f10',
  '353881304':'617de2799f0c10c534462830d7d0ceba84f7ba2f4a88ae6e8d096182709f74d7',
  '388905349':'03791dd861f0a6c16c719f0e58f4306eb7c3bc9fe4043100fa1b038333ad7feb',
};
const registry = await packet('legends-numeric-registry-', registrySha);
const {reviews, unresolved} = historyAccountReviews(registry, ['221532774'], reviewedAt);
assert.deepEqual(unresolved, []);
for (const [id,digest] of Object.entries(profiles)) {
  const capture = await packet('legends-numeric-' + id + '-', digest);
  assert(capture.observation.source.fetchedAt <= reviewedAt);
  const {review} = prepareCurrentProfile(capture, digest, {accountIds:[id], reviewedAt});
  reviews.push(review);
}
for (const review of reviews) {
  const [{accountId,steam64}] = review.accounts;
  assert.equal(steam64, String(76561197960265728n + BigInt(accountId)));
}
const audit = await packet('legends-prior-bo3-review-', reviewSha);
const reserve = await packet('legends-reserve-', audit.reserveSha);
const {report} = await pinned(dir + 'puckchamp-prior-history.json','caeced87b2789cc0be5895848fe68106fb525939987cf634385280a30ea787e3');
for (const ref of [report.leagues,report.heroes]) assert.equal(sha(ref.rawBody), ref.source.payloadSha256);
const groups = audit.series.filter(s => ['opendota:770563','opendota:770767'].includes(s.key));
assert.equal(groups.length, 2);
const inputs = new Map();
for (const group of groups) {
  const clear = reserve.result.find(row => row.key === group.key);
  assert(clear && !clear.reserved && !clear.inCandidate && group.complete && group.tier === 'premium');
  assert.deepEqual(group.maps.map(m => m.id), clear.mapIds);
  for (const {id,digest} of group.maps) {
    const observation = await packet('legends-map-' + id + '-', digest);
    assert.equal(sha(observation.rawBody), observation.source.payloadSha256);
    const map = JSON.parse(observation.rawBody);
    assert.equal(String(map.match_id),id);
    assert.equal(String(map.leagueid),clear.league);
    assert.equal('opendota:' + map.series_id,group.key);
    inputs.set(id, {observation,map});
  }
}
assert.equal(inputs.size,5);
const name = 'pc2_puckchamp_history_trial';
const url = new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(url.hostname));
url.pathname = '/' + name;
const db = createDatabase(url.href);
try {
  const result = await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const {rows:[target]} = await sql`SELECT current_database() AS name`.execute(tx);
    assert.equal(target.name,name);
    const provisioner = new IdentityProvisioner(tx);
    const proofResults = [];
    for (const review of reviews) {
      const plan = await provisioner.preview(review);
      assert.notEqual(plan.status,'blocked',review.accounts[0].accountId);
      const applied = await provisioner.apply(review,plan.fingerprint);
      proofResults.push({account:review.accounts[0],playerId:applied.planAfter.rows[0].playerId,
        provenance:review.source,proofStatus:applied.planAfter.status});
    }
    const accounts = [...new Set([...inputs.values()].flatMap(({map})=>map.players.map(p=>String(p.account_id))))].sort();
    const evidence = await readAccountEvidence(tx,accounts);
    const ids = new Map(accounts.map(id=>{
      const resolved = resolveIdentity(evidence,id,null);
      assert.equal(resolved.status,'verified',id);
      return [id,resolved.playerId];
    }));
    assert.equal(ids.get('107023378'),'590');
    const importer = new IngestionService(tx,{
      getMatchSource:id=>inputs.get(id).observation, getHeroes:()=>report.heroes, getLeagues:()=>report.leagues,
    });
    const verifier = new OutcomeVerifier(tx);
    const series = [];
    for (const group of groups) {
      const maps = [], wins = new Map();
      for (const {id} of group.maps) {
        const {observation,map} = inputs.get(id);
        const imported = await importer.ingest(id);
        assert(['accepted','partial'].includes(imported.status),id + ': ' + imported.status);
        const {rows:[stamp]} = await sql`SELECT clock_timestamp() AS at`.execute(tx);
        const outcome = await verifier.verifyProMap({matchId:id,snapshotAt:stamp.at.toISOString(),teamASide:'radiant'});
        assert.equal(outcome.status,'verified',id);
        assert.equal(outcome.outcomeReceiptId,imported.receiptId);
        assert.equal(outcome.sourceEvidence.payloadSha256,observation.source.payloadSha256);
        assert.equal(outcome.sourceEvidence.receiptFetchedAt,observation.source.fetchedAt);
        assert.equal(outcome.teamAWon,map.radiant_win);
        assert.equal(Date.parse(outcome.startedAt),map.start_time * 1000);
        assert.equal(Date.parse(outcome.completedAt),(map.start_time + map.duration) * 1000);
        if (maps.length) assert(maps.at(-1).outcome.completedAt <= outcome.startedAt);
        const {rows:slots} = await sql`SELECT player_slot AS slot, side, source_account_id::text AS account,
          player_id::text AS player FROM match_players WHERE match_id=${id} ORDER BY player_slot`.execute(tx);
        const expected = map.players.map(p=>({slot:p.player_slot,side:p.player_slot < 128 ? 'radiant' : 'dire',
          account:String(p.account_id),player:ids.get(String(p.account_id))})).sort((a,b)=>a.slot-b.slot);
        assert.deepEqual(slots,expected);
        assert.equal(new Set(slots.map(p=>p.player)).size,10);
        const winner = map.radiant_win ? map.radiant_team_id : map.dire_team_id;
        assert(![...wins.values()].includes(2));
        wins.set(winner,(wins.get(winner) ?? 0) + 1);
        maps.push({matchId:id,receiptId:imported.receiptId,dataRevision:imported.dataRevision,outcome,slots});
        console.log(id,imported.status,imported.duplicate ? 'existing' : 'new');
      }
      assert([...wins.values()].includes(2));
      series.push({seriesKey:group.key,maps});
    }
    return {format:'sigma-ynt-history-trial-v1',database:name,reviewSha,registrySha,profiles,reviewedAt,
      proofResults,participantAccounts:accounts.length,series};
  });
  const bytes = JSON.stringify(result,null,2) + '\n';
  const path = dir + 'sigma-ynt-history-trial-' + sha(bytes) + '.json';
  try { await writeFile(path,bytes,{flag:'wx'}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  assert.equal(sha(await readFile(path)),sha(bytes));
  console.log(path,result.participantAccounts);
} finally { await db.destroy(); }
