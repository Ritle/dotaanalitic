import assert from 'node:assert/strict';
import {evidenceMicros} from './bo3-rolling-core.mjs';

// Links are a versioned input for a future evaluation window. Preserve the observed Steam32.
export function groupBo3History(history, cutoffAtUs, links) {
  const primaryByAdditional = new Map(), primaryIds = new Set(), expectedPlayers = new Map();
  for (const link of links) {
    const {primaryId, additionalId, primaryAccount, additionalAccount} = link;
    for (const id of [primaryId, additionalId, primaryAccount, additionalAccount]) assert.match(id, /^[1-9]\d*$/);
    assert(evidenceMicros(link.confirmedAt) < BigInt(cutoffAtUs), 'link after forecast cutoff');
    assert(primaryId !== additionalId && primaryAccount !== additionalAccount, 'self link');
    assert(!primaryByAdditional.has(additionalId), 'ambiguous additional player');
    primaryByAdditional.set(additionalId, primaryId);
    primaryIds.add(primaryId);
    for (const [account, player] of [[primaryAccount,primaryId],[additionalAccount,additionalId]]) {
      assert(!expectedPlayers.has(account) || expectedPlayers.get(account) === player, 'account owner conflict');
      expectedPlayers.set(account, player);
    }
  }
  for (const id of primaryIds) assert(!primaryByAdditional.has(id), 'nested player groups');
  function sides(row) {
    function member(slot) {
      const expected = expectedPlayers.get(slot.accountId);
      const observedId = String(slot.playerId);
      const grouped = primaryIds.has(observedId) || primaryByAdditional.has(observedId);
      assert(!grouped || expected !== undefined, 'unconfirmed Steam32 for grouped player');
      assert(expected === undefined || expected === slot.playerId, 'history and account evidence disagree');
      return {...slot, playerId:expected === undefined ? slot.playerId : primaryByAdditional.get(expected) ?? expected};
    }
    const teamA = row.teamA.map(member), teamB = row.teamB.map(member);
    assert.equal(new Set([...teamA,...teamB].map(p=>p.playerId)).size, 10, 'same player in two slots');
    return {...row, teamA, teamB};
  }
  const maps = history.map(sides);
  const seen = new Map();
  const byStart = (a,b) => Math.sign(Number(BigInt(a.startedAtUs)-BigInt(b.startedAtUs)));
  for (const map of maps.toSorted(byStart)) {
    for (const p of [...map.teamA,...map.teamB]) {
      if (!primaryIds.has(p.playerId)) continue;
      const end = seen.get(p.playerId);
      assert(end === undefined || end <= BigInt(map.startedAtUs), 'overlapping maps for grouped player');
      seen.set(p.playerId, BigInt(map.completedAtUs));
    }
  }
  return {maps, lineup:sides};
}
