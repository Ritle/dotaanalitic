import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pinned, sha} from './research-inputs.mjs';

// Only the previously disclosed PGL Wallachia 5 series with frozen predictions.
export async function wallachiaMaps(root, capture = false) {
  const outcomes = await pinned('docs/evidence/s3-09-wallachia-development-outcomes.json',
    '28f36bf43c39451382b08aef7f6e21b8b473b8a5c2fceb11bddecb56eec1b6a5');
  const source = JSON.parse(outcomes.body).rows.filter(row => row.leagueid === '18358');
  assert.equal(source.length, 93);
  assert.equal(new Set(source.map(m => m.match_id)).size, source.length);
  const dir = join(root, 'wallachia-5-practice');
  if (capture) await mkdir(dir, {recursive: true});
  const maps = [];
  for (let offset = 0; offset < source.length; offset += 4) {
    const batch = source.slice(offset, offset + 4);
    const fields = 'id seriesId leagueId startDateTime durationSeconds gameVersionId radiantTeamId direTeamId didRadiantWin players { playerSlot steamAccountId isRadiant }';
    const keys = batch.map(({match_id: id}) => {
      assert(/^[1-9]\d+$/.test(id));
      return 'm' + id + ': match(id:' + id + ') { ' + fields + ' }';
    });
    const query = 'query WallachiaPractice { ' + keys.join(' ') + ' }';
    const receipt = await patchReceipt(dir, query, capture);
    for (const row of batch) {
      const m = JSON.parse(receipt.body).data['m' + row.match_id];
      assert(m && String(m.id) === row.match_id && String(m.seriesId) === row.series_id);
      assert.equal(String(m.leagueId), row.leagueid);
      assert.equal(m.startDateTime, row.start_time);
      assert.equal(m.durationSeconds, row.duration);
      assert.equal(String(m.radiantTeamId), row.radiant_team_id);
      assert.equal(String(m.direTeamId), row.dire_team_id);
      assert.equal(m.didRadiantWin, row.radiant_win);
      assert(m.players.every(p => p.isRadiant === (p.playerSlot < 128)));
      maps.push({id:row.match_id, series:row.series_id, league:row.leagueid, start:row.start_time,
        end:row.start_time + row.duration, versionId:m.gameVersionId,
        slots:m.players.map(p => [p.playerSlot, String(p.steamAccountId)]), sourceSha256:receipt.sha256});
    }
  }
  return maps;
}

export async function patchReceipt(dir, query, capture) {
  const file = join(dir, sha(query) + '.json');
  let receipt;
  try { receipt = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (!capture || error.code !== 'ENOENT') throw error;
    const token = process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i, '');
    assert(token && !/[\r\n]/.test(token), 'STRATZ credential unavailable');
    await delay(1500);
    const response = await fetch('https://api.stratz.com/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
      headers: {'User-Agent':'STRATZ_API', Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
      body: JSON.stringify({query}),
    });
    assert(response.ok, 'STRATZ HTTP ' + response.status + ', Retry-After ' + response.headers.get('retry-after'));
    const body = await response.text();
    assert(!JSON.parse(body).errors, 'STRATZ GraphQL error');
    receipt = {query, body, sha256:sha(body), fetchedAt:new Date().toISOString()};
    await writeFile(file, JSON.stringify(receipt) + '\n', {flag:'wx'});
  }
  assert.equal(receipt.query, query);
  assert.equal(sha(receipt.body), receipt.sha256);
  return receipt;
}
