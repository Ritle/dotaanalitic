import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';

const groups = [16684,16685,16741];

// Keep participant codes local to a group. Playoff pairings are unnecessary for this audit.
export function projectGroups(schedule) {
  const codes = new Map(groups.map(stage => [stage,new Map()]));
  return {...schedule,rows:schedule.rows.map(({teams,...row}) => {
    const roster = codes.get(row.stage);
    if (!roster) return row;
    assert(teams.length === 2 && teams.every(t => typeof t==='string' && t.trim()) && teams[0] !== teams[1]);
    const pair = teams.map(t => {
      if (!roster.has(t)) roster.set(t,roster.size+1);
      return roster.get(t);
    }).sort((a,b) => a-b);
    return {...row,pair};
  })};
}

export function roundRobins(schedule) {
  return groups.map(stage => {
    const rows = schedule.rows.filter(m => m.stage===stage).sort((a,b) => Date.parse(a.beginAt)-Date.parse(b.beginAt));
    const participants = new Set(), pairs = new Set(), additionalMeetings = [];
    for (const row of rows) {
      const [a,b] = row.pair;
      assert(row.pair.length===2 && Number.isInteger(a) && Number.isInteger(b) && a>0 && a<b);
      participants.add(a);
      participants.add(b);
      const key = a+'-'+b;
      if (pairs.has(key)) {
        assert(pairs.size===28 && row.format===3,'Extra match before complete round robin or unexpected format');
        additionalMeetings.push(String(row.id));
      } else {
        assert.equal(row.format,stage===16741 ? 3 : 2);
        pairs.add(key);
      }
    }
    assert(participants.size===8 && pairs.size===28,'Incomplete eight-team round robin');
    return {stage,participants:participants.size,uniquePairs:pairs.size,additionalMeetings};
  });
}

const policy = {name:'DreamLeague Season 26',leagueId:'18111',edition:'9317',stages:[...groups,16742],
  timeZone:'UTC',catalogEntry:['DreamLeague','Season 26 2025'],format:'bo3-dl26-schedule-review-v1',
  scheduleSha:'af76f4d2c745b41ce343247b5a9f85cfbfe957d3dd76f92e03facf35efca2893',roundRobins};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reconcileCompleteSchedule(policy,process.argv.slice(2));
}
