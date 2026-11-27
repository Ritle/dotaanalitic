import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const fixture = '1793327';
const mapDigests = {
  '9088831675': '97ba41b3ce92dabe4aae363e9bc60d92c46367913efb1e2604f4720a3c684e17',
  '9088923051': '3386c488445b520f24065c3e0f6973361a805376f06fc111470f576dc004d474'
};

export function loadSources(dump, details) {
  assert.equal(sha(readFileSync(dump)), '6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668');
  // Read only COPY text for the four named tables. No SQL from the dump is executed.
  function rows(table) {
    const copy = execFileSync(process.env.PG_RESTORE || 'pg_restore', ['-a','-t',table,'-f','-',dump],
      {encoding:'utf8',maxBuffer:128 * 1024 * 1024});
    return copy.split(/\r?\n/).filter(line => /^[a-f0-9-]+\t/.test(line)).map(line =>
      line.split('\t').map(field => field.replace(/\\([\\nrt])/g, (_, c) => ({n:'\n',r:'\r',t:'\t','\\':'\\'})[c])));
  }
  function only(matches) {
    assert.equal(matches.length, 1, 'archive selection must be unique');
    return matches[0];
  }
  const saved = only(rows('journal_provider_result_receipts').filter(row => row[1] === fixture));
  const [,,receiptText,receiptHash,terminal,recordedAt] = saved;
  assert.equal(sha(receiptText),receiptHash);
  assert.equal(receiptHash,'a4ecb895f29eba44cbb0fd68485935aa58b7e8a1f15198f8442ba1f0012bedeb');
  const {data,source} = JSON.parse(receiptText);
  assert.equal(source.provider,'pandascore');
  assert.equal(source.endpoint,'/matches/'+fixture);
  assert(Date.parse(source.fetchedAt) <= Date.parse(recordedAt));
  const target = only(rows('v1_schedule_targets').filter(row => row[1] === fixture && row[2] === '1'));
  assert.equal(sha(target[6]),target[7]);
  const {observation} = JSON.parse(target[6]);
  const m = observation.match;
  assert.equal(m.providerMatchId,fixture);
  assert.equal(m.status,'not_started');
  assert(Date.parse(observation.recordedAt) < Date.parse(m.scheduledAt));
  assert.deepEqual([data.league_id,data.serie_id,data.tournament_id].map(String),
    [m.league.providerLeagueId,m.eventSeries.providerEventSeriesId,m.tournament.providerTournamentId]);
  const ids = m.opponents.map(team => team.providerTeamId);
  assert.deepEqual(ids,['1669','139517']);
  const checked = checkPandaSeriesResult(data,{id:fixture,teamA:ids[0],teamB:ids[1]},source.fetchedAt);
  assert.equal(checked.status,'verified_provider_result');
  assert.equal(checked.bestOf,3);

  const bindings = rows('expected_roster_catalogue_bindings');
  const rosters = ids.map(id => {
    const binding = only(bindings.filter(row => row[3] === id && Date.parse(row[6]) < Date.parse(checked.startedAt)));
    const request = JSON.parse(binding[7]);
    const decision = JSON.parse(binding[8]);
    assert.equal(request.confirmedByOwner,true);
    assert.equal(decision.usable,true);
    assert.equal(request.rosterSha256,decision.source.rosterSha256);
    return {id,rosterSha:request.rosterSha256,accounts:request.players.map(p => p.accountId).sort()};
  });
  const archived = JSON.parse(readFileSync(details,'utf8'));
  const maps = archived.map(({body,source}) => {
    const map = JSON.parse(body), id = String(map.match_id);
    assert.equal(sha(body),mapDigests[id]);
    assert.equal(source.payloadSha256,mapDigests[id]);
    assert.equal(source.endpoint,'/matches/'+id);
    assert.equal(String(map.series_id),'1167943');
    assert.equal(String(map.leagueid),'20486');
    assert.equal(map.series_type,1);
    const begin = map.start_time * 1000, end = begin + map.duration * 1000;
    assert(begin < end && end <= Date.parse(source.fetchedAt));
    const game = only(data.games.filter(g => checked.providerGameIds.includes(String(g.id))
      && begin < Date.parse(g.end_at) && end > Date.parse(g.begin_at)));
    for (const [side,offset,index] of [['radiant',0,1],['dire',128,0]]) {
      const accounts = map.players.filter(p => p.player_slot >= offset && p.player_slot < offset+5).map(p => String(p.account_id)).sort();
      assert.equal(new Set(accounts).size,5);
      assert.deepEqual(accounts,rosters[index].accounts);
      assert.equal(map[side+'_team'].team_id,map[side+'_team_id']);
      assert.equal(String(map[side+'_team_id']),['7119388','10331884'][index]);
    }
    return {id,begin,end,gameId:String(game.id),position:game.position,map,source,rawBody:Buffer.from(body)};
  }).sort((a,b) => a.position-b.position);
  assert.deepEqual(maps.map(m => m.id),Object.keys(mapDigests));
  assert.deepEqual(maps.map(m => m.gameId),checked.providerGameIds);
  assert.deepEqual(maps.map(m => m.position),[1,2]);
  assert(maps[0].end <= maps[1].begin);
  const references = rows('provider_reference_snapshots');
  function reference(endpoint) {
    const row = references.filter(r => r[1]==='opendota' && r[2]===endpoint && r[3]==='opendota-provider-v2'
      && Date.parse(r[5])<=Date.parse(maps[0].source.fetchedAt)).sort((a,b)=>Date.parse(b[5])-Date.parse(a[5]))[0];
    assert(row,'missing archived reference '+endpoint);
    return {data:JSON.parse(row[6]),source:{endpoint,adapterVersion:row[3],payloadSha256:row[4],fetchedAt:new Date(row[5]).toISOString()}};
  }
  return {receiptText,receiptHash,terminal:terminal==='t',recordedAt,observation,checked,maps,rosters,
    heroes:reference('/heroes'),leagues:reference('/leagues')};
}
