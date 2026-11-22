import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {replay} from './bo3-blast-ix-native-maps.mjs';
import {pinned} from './bo3-history-queue-details.mjs';
import {verifiedSlots} from './bo3-summer-screen.mjs';
import {id,sha} from './exposure-ledger-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const sorted = items => [...items].sort();
const validAccount = id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && BigInt(id) < 4294967295n;

// Call with map membership independently reconciled against a numbered series record.
// Missing actual accounts are unknown; contradictory map identities fail the review.
export function comparePlayedSeries({target, expected, observedAt = null, meeting, membership, details, nativeRows}) {
  assert.equal(target.matchId, meeting.id, 'different meeting');
  assert.equal(membership.meeting, target.matchId, 'different map membership');
  assert.equal(meeting.edition, target.editionId);
  assert.equal(meeting.stage, target.stageId);
  assert(meeting.bestOf === 3 && meeting.status === 'finished' && meeting.forfeit === false);
  assert.deepEqual(sorted(meeting.teams.map(t => t.id)), sorted(target.teamIds));
  assert(target.teamIds.length === 2 && new Set(target.teamIds).size === 2);
  assert.deepEqual(sorted(Object.keys(expected)), sorted(target.teamIds));
  const accounts = Object.values(expected).flat();
  assert(Object.values(expected).every(a => a.length === 5) && accounts.every(validAccount) && new Set(accounts).size === 10);
  const n = membership.maps.length;
  assert([2,3].includes(n) && details.length === n && meeting.games.length === n);
  assert.equal(new Set(membership.maps.map(m => m.nativeMapId)).size, n);
  assert.equal(new Set(membership.maps.map(m => m.pandaGameId)).size,n);
  const score = Object.fromEntries(target.teamIds.map(id => [id,0]));
  let lastEnd = 0;
  const maps = membership.maps.map((ref,i) => {
    const source = details.find(d => String(d.fields.match_id) === ref.nativeMapId);
    const native = nativeRows.find(r => r.match_id === ref.nativeMapId);
    const game = meeting.games.find(g => g.id === ref.pandaGameId);
    assert(source && native && game && game.parent === meeting.id && game.position === i+1 && ref.position === i+1);
    assert(game.status === 'finished' && game.finished === true && game.forfeit === false);
    const m = source.fields;
    assert.equal(source.endpoint,'/matches/' + ref.nativeMapId);
    assert.equal(String(m.leagueid),target.nativeLeagueId);
    assert.equal(String(m.leagueid),native.leagueid);
    assert.equal(m.lobby_type,1);
    assert.equal(m.start_time,native.start_time);
    assert.equal(m.duration,native.duration);
    assert.equal(m.duration,game.duration);
    assert(Number.isSafeInteger(m.duration) && m.duration > 0 && Number.isSafeInteger(m.start_time) && m.start_time >= lastEnd);
    assert(Number.isFinite(Date.parse(game.beginAt)) && Math.abs(Date.parse(game.beginAt)-m.start_time*1000)<=600000,
      'unresolved first-party clock disagreement');
    lastEnd = m.start_time + m.duration;
    assert(Date.parse(source.fetchedAt) >= lastEnd*1000);
    if (m.series_id == null || m.series_id === 0) assert(ref.directSeriesId === null && membership.card);
    else assert(String(m.series_id) === membership.openDotaSeriesId && m.series_type === 1);
    assert.equal(typeof m.radiant_win,'boolean');
    assert.equal(m.radiant_win,native.radiant_win);
    const sides = ['radiant','dire'].map(s => {
      assert.equal(String(m[s+'_team_id']),native[s+'_team_id']);
      return meeting.teams.find(t => t.name === native[s])?.id;
    });
    assert.deepEqual(sorted(sides), sorted(target.teamIds));
    const winner = sides[m.radiant_win ? 0 : 1];
    assert.equal(game.winner,winner);
    assert(Object.values(score).every(v => v < 2),'map after terminal score');
    score[winner]++;
    const slots = Array.isArray(source.slots) ? [...source.slots].sort((a,b) => a[0]-b[0]) : [];
    const overlaps = verifiedSlots(slots) ? Object.fromEntries(sides.map((team,j) => {
      const played = slots.slice(j*5,j*5+5).map(p => p[1]);
      return [team,played.filter(id => expected[team].includes(id)).length];
    })) : null;
    return {mapId:ref.nativeMapId, providerStart:game.beginAt, nativeStart:new Date(m.start_time*1000).toISOString(),
      overlaps, lineup:overlaps === null ? 'unknown' : Object.values(overlaps).every(n => n === 5) ? 'matched' : 'changed'};
  });
  assert.equal(score[meeting.winner],2);
  assert.deepEqual(sorted(meeting.results.map(r=>r.team)),sorted(target.teamIds));
  for(const r of meeting.results) assert.equal(r.wins,score[r.team]);
  const first = maps[0];
  const deadline = Math.min(...[target.scheduledAt,first.nativeStart,first.providerStart].map(Date.parse));
  assert(Number.isFinite(deadline));
  if(observedAt !== null) assert(Number.isFinite(Date.parse(observedAt)));
  return {matchId:meeting.id, winner:meeting.winner, score, firstMapLineup:first.lineup, maps,
    timely:observedAt === null ? null : Date.parse(observedAt)<deadline};
}

// Evidence must come from an independent native-map reconciliation for this meeting.
// Only expose the comparison. The private probability never enters this report.
export async function checkPilotMatch(matchId,evidence) {
  const key=id(matchId);
  assert.equal(evidence.meeting.id,key,'different meeting');
  const scopeBytes=await readFile(prefix+'blast-ix-pilot-scope.json');
  const scope=JSON.parse(scopeBytes), target=scope.matches.find(t=>t.matchId===key);
  assert(target,'outside pilot scope');
  const dir='.tools/blast-ix-pilot/';
  const bytes=await readFile(dir+'primary-'+key+'.json');
  const saved=JSON.parse(bytes), receipt=JSON.parse(await readFile(dir+'seal-'+key+'.json'));
  assert.equal(sha(bytes),receipt.sha256);
  assert.equal(saved.scopeSha256,sha(scopeBytes));
  assert.equal(saved.matchId,key);
  assert.equal(saved.match.stageId,target.stageId);
  assert(Date.parse(saved.cutoffAt)<=Date.parse(receipt.observedAt));
  assert.equal(saved.bindings.length,2);
  const teams=saved.match.teams.map(t=>t.id);
  assert.deepEqual(sorted(teams),sorted(saved.bindings.map(b=>b.provider)));
  const expected=Object.fromEntries(saved.bindings.map((b,i)=>[b.provider,saved.scenario[i?'teamB':'teamA'].map(p=>p.accountId)]));
  return comparePlayedSeries({...evidence,expected,observedAt:receipt.observedAt,target:{
    matchId:key,stageId:target.stageId,editionId:scope.editionId,nativeLeagueId:scope.nativeLeagueId,
    scheduledAt:saved.deadline,teamIds:teams}});
}

export async function archivedControl() {
  const control = await pinned(prefix+'blast-ix-first-map-control.json','49d05e91bc29f4677dfcf40a77b13ad00646352e2d8287ec722edf128dcbe133');
  const {report} = await replay(control.capturedAt);
  const sources = (await pinned(prefix+'blast-ix-native-map-sources.json',report.sources[prefix+'blast-ix-native-map-sources.json'])).sources;
  const meeting = sources.panda.rows.find(r=>r.id===control.matchId);
  const membership = report.links.find(r=>r.meeting===control.matchId);
  const audit = await pinned(prefix+'blast-ix-input-readiness.json','67fec66eb17c23e7cc0ddb133f8defb0c88b16b64d646c7b07688f9486e0c819');
  const original = audit.rows.find(r=>r.matchId===control.matchId);
  assert.equal(control.rosterSource.payloadSha256,audit.sources.rosterStages.find(r=>r.stageId===original.stageId).source.payloadSha256);
  const expected = Object.fromEntries(control.expected.map(t=>[t.providerTeamId,t.rosterIds.map(pid=>{
    const links=t.links.filter(r=>r.provider===pid);
    assert(links.every(r=>r.linked<=control.rosterSource.fetchedAt && r.bound<=control.rosterSource.fetchedAt));
    const accounts=new Set(links.map(r=>r.account));
    assert.equal(accounts.size,1);
    return [...accounts][0];
  })]));
  const input={target:{...original,editionId:'11187',nativeLeagueId:'20208'},expected,meeting,membership,
    details:control.maps,nativeRows:sources.od.rows};
  const result=comparePlayedSeries(input);
  assert(Date.parse(control.rosterSource.fetchedAt)<Date.parse(result.maps[0].nativeStart));
  return {input,result};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const args=process.argv.slice(2);
  assert(args.length===0 || (args.length===3 && args[0]==='--pilot'),'expected --pilot MATCH_ID RECONCILED_EVIDENCE.json');
  const result=args.length?await checkPilotMatch(args[1],JSON.parse(await readFile(args[2]))):(await archivedControl()).result;
  console.log(JSON.stringify(result,null,2));
}
