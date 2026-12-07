import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {bindCompleteSchedule} from './reconcile-fissure-playground-schedule.mjs';
import {reconcileCompleteSchedule} from './reconcile-complete-bo3-schedule.mjs';
import {pinned,sha} from './research-inputs.mjs';

function pair(names) {
  assert(names.length===2 && names.every(n => typeof n==='string' && n.trim()));
  const keys=names.map(n => n.trim().toLowerCase()).sort();
  assert.notEqual(keys[0],keys[1]);
  return keys;
}

export function bindByOpponent(review,opponents,native,maps,inventory) {
  const ambiguous=review.meetings.filter(m => m.candidates.length>1);
  assert.deepEqual(opponents.map(o => String(o.id)).sort(),ambiguous.map(m => m.meetingId).sort());
  const byMap=new Map(native.map(row => [row.match_id,row]));
  assert.equal(byMap.size,native.length);
  const bindings=new Map();
  const meetings=review.meetings.map(m => {
    if (m.candidates.length<=1) return m;
    const observed=opponents.find(o => String(o.id)===m.meetingId);
    assert.equal(observed.stage,m.stage);
    const expected=pair(observed.teams);
    const candidates=m.candidates.filter(id => {
      const group=maps.filter(row => row.series_id===id);
      assert([2,3].includes(group.length));
      const pairs=group.map(row => {
        const teams=byMap.get(row.match_id);
        assert.equal(teams?.series_id,id,'Missing opponent evidence for a candidate map');
        return pair([teams.radiant_name,teams.dire_name]);
      });
      assert(pairs.every(names => names.every((n,i) => n===pairs[0][i])),'Inconsistent opponents across maps');
      const count=expected.filter(name => pairs[0].includes(name)).length;
      if (count) bindings.set(m.meetingId,count===2?'intervals_and_both_opponents':'intervals_and_one_unique_opponent');
      return count>0;
    });
    assert.equal(candidates.length,1,'Opponent evidence must select exactly one time-compatible series');
    return {...m,candidates};
  });
  return bindCompleteSchedule({...review,meetings},opponents,native,maps,inventory)
    .map(row => ({...row,binding:bindings.get(row.meetingId) ?? row.binding}));
}

async function bindParallel(keyPrefix,pins,review,maps,inventory,archived) {
  const pairEvidence=archived ? archived.pairEvidence : {};
  for (const [key,digest] of Object.entries(pins)) {
    if (!archived) pairEvidence[key]=await pinned('.tools/'+keyPrefix+'-parallel-'+key+'.json',digest);
    assert.equal(sha(JSON.stringify(pairEvidence[key])+'\n'),digest);
  }
  return {rows:bindByOpponent(review,pairEvidence.meeting.rows,pairEvidence.native.rows,maps,inventory),pairEvidence};
}

const policies={
  ti25:{name:'The International 2025',leagueId:'18324',edition:'9555',
    stages:[17283,17504,17505],timeZone:'Europe/Berlin',catalogEntry:['The International','2025'],
    format:'bo3-ti25-schedule-review-v1',scheduleSha:'124b4fd168ccd95a11540c68fbe1ac394af78b1952f2961a257fb5a5eb46a2b5',
    pins:{meeting:'f54ae88d19bb204a3d06c69b002f29b78329aeafbe9d28a09d3aa0a031721a7f',
      native:'d14a6901974c5952d21d6bb12c339bbfb46a3dabd6be5d1a992d8d2de0c00901'}},
  blast4:{name:'BLAST SLAM IV',leagueId:'17419',edition:'9779',stages:[17803,17805,17775],includeBo1:true,
    timeZone:'Asia/Singapore',catalogEntry:['BLAST Slam','Season 4 2025'],format:'bo3-blast4-schedule-review-v1',
    scheduleSha:'23fa362878816eace9e71b10d4dbb9ff924d4c1412dbf92bb318f7828c52e102'},
  wall6:{name:'PGL Wallachia Season 6',leagueId:'18920',edition:'9857',stages:[17997,18016],timeZone:'Europe/Bucharest',
    catalogEntry:['PGL','Wallachia season 6 2025'],format:'bo3-wall6-schedule-review-v1',
    scheduleSha:'e32f2a0bcf8620a94df0e9776db781223b0a8ed14d9a13626671b4b2bbc1f8da',
    pins:{meeting:'4b361ca0dca31f0f20e121f246dea5a6733583957b0ce49f205342a2e982261c',
      native:'7cc5ffd40c2d7450177a769c93188745717f3346b23e222e35d4210faa4dc590'}}
};

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [key,...args]=process.argv.slice(2);
  assert(Object.hasOwn(policies,key),'Expected ti25, blast4 or wall6');
  const policy=policies[key];
  await reconcileCompleteSchedule({...policy,bindParallel:policy.pins && bindParallel.bind(null,key,policy.pins)},args);
}
