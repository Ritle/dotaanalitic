import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createDatabase, PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {PandaScoreClient, DurablePandaScoreBudget} from '../../packages/ingestion/dist/index.js';

const [output, ...extra] = process.argv.slice(2);
assert(output && !extra.length, 'expected_new_schedule_projection_path');
const db = createDatabase(process.env.DATABASE_URL);
try {
  const client = new PandaScoreClient({apiToken: process.env.PANDASCORE_API_TOKEN, maxRequests: 1}, {
    budget: new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)),
  });
  const {data, source} = await client.getQualifierMeetings('22545');
  assert.equal(data.length, 72, 'unexpected_swiss_stage_size');
  const meetings = data.map(m => ({id: m.id, beginAt: m.begin_at, teams: m.opponents.map(t => t.opponent.id)}));
  const evidence = {format: 'dl30-swiss-team-clocks-v1', stage: '22545', source, meetings};
  await writeFile(output, JSON.stringify(evidence, null, 2)+'\n', {flag: 'wx'});
  console.log(meetings.length, 'meetings;', meetings.filter(m => m.beginAt && m.teams.length === 2).length, 'with both teams and start');
} finally {
  await db.destroy();
}
