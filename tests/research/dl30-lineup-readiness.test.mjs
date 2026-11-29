import assert from 'node:assert/strict';
import {test} from 'node:test';
import {organizerTeams, previousRosterCandidate} from '../../tools/research/dl30-lineup-readiness.mjs';

const html = names => names.map(name => `<h3 class="elementor-image-box-title">${name}</h3>`).join('\n');
const names = Array.from({length:24}, (_, index) => 'Team ' + index);

test('accepts 24 distinct organizer team cards and rejects incomplete or duplicate lists', () => {
  assert.deepEqual(organizerTeams(html(names)), names);
  assert.throws(() => organizerTeams(html(names.slice(1))), /full list/);
  assert.throws(() => organizerTeams(html([...names.slice(1),'TEAM 1'])), /full list/);
});

test('uses the latest candidate for one ID and stops when the same name has different IDs', () => {
  const snapshot = (stageId, providerTeamId) => ({stageId,data:[{name:'Test Team',providerTeamId}]});
  const recent = snapshot('9','8');
  assert.deepEqual(previousRosterCandidate(' Test   TEAM ', [recent,snapshot('7','8')]),
    {status:'candidate',stageId:'9',teamId:'8'});
  assert.deepEqual(previousRosterCandidate('Test Team', [recent,snapshot('7','6')]), {status:'ambiguous_team_name'});
  assert.deepEqual(previousRosterCandidate('Test Academy',[recent]), {status:'no_saved_candidate'});
});
