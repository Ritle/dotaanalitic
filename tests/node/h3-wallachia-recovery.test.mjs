import assert from 'node:assert/strict';
import test from 'node:test';
import {alignTeams} from '../../tools/research/recover-h3-wallachia-h2.mjs';

const targets = [['3','5'],['5','3'],['5','3']].map((teams,i) => ({matchId:String(i),teams}));
const row = {teamAId:'8',teamBId:'9',pairedEligible:true,seriesKey:'key',teamASide:'radiant'};
const frozen = new Map([['0',row],['1',{...row,teamASide:'dire'}]]);

test('switches of side follow teams even when the first map was missing', () => {
  assert.deepEqual(alignTeams(targets,frozen,'key'),['radiant','dire','dire']);
  assert.deepEqual(alignTeams(targets.slice(0,2),new Map([['1',frozen.get('1')]]),'key'),['radiant','dire']);
});

test('reject conflicting anchors, partial bindings and unrelated opponents', () => {
  assert.throws(() => alignTeams(targets,new Map([['0',row],['1',row]]),'key'),/organization_conflict/);
  assert.throws(() => alignTeams(targets,new Map(),'key'));
  assert.throws(() => alignTeams(targets,frozen,'other'));
  assert.throws(() => alignTeams([...targets.slice(0,2),{matchId:'2',teams:['5','7']}],frozen,'key'),/wrong_teams/);
});
