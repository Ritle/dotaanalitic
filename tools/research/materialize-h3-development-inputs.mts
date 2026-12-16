import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DRAFT_HERO_CONTEXT_POLICY, summarizeDraftHeroHistory} from './draft-hero-context-feature.mts';

type HistoricalMap = Parameters<typeof summarizeDraftHeroHistory>[0][number];
type Target = {
  matchId: string; seriesKey: string; window: string; startedAt: string; teamASide: string;
  serverBuild: string; featureHistoryCutoffAtUs: string; catalogueRevision: string;
  teamA: number[]; teamB: number[]; historyIds: string[]; h2: number[]; profiles: number[];
};
type Input = {
  history: Record<string, HistoricalMap>;
  h2Order: string[];
  profileOrder: string[];
  common: Target[];
};

const request: Input = JSON.parse(readFileSync(0, 'utf8'));
const h2 = request.h2Order;
const h3 = [...h2, ...DRAFT_HERO_CONTEXT_POLICY.featureOrder];
const h3Profiles = [...h3, ...request.profileOrder];
assert(new Set(h3Profiles).size === h3Profiles.length);
const rows = request.common.map(({teamA, teamB, historyIds, h2: h2Inputs, profiles, ...target}) => {
  assert.equal(new Set([...teamA, ...teamB]).size, 10);
  assert.equal(h2Inputs.length, h2.length);
  assert.equal(profiles.length, request.profileOrder.length);
  assert(!historyIds.includes(target.matchId));
  const history = historyIds.map(id => {
    const map = request.history[id];
    assert(map && map.matchId === id);
    return map;
  });
  const diagnostic = summarizeDraftHeroHistory(history, teamA, teamB);
  const inputs = [
    ...h2Inputs, ...DRAFT_HERO_CONTEXT_POLICY.featureOrder.map(key => diagnostic.features[key]), ...profiles,
  ];
  assert(inputs.every(Number.isFinite), `Incomplete inputs for ${target.matchId}`);
  return {...target, historyIds, historyCoverage: diagnostic.coverage, inputs};
});
assert.equal(new Set(rows.map(row => row.matchId)).size, rows.length);
process.stdout.write(JSON.stringify({orders: {H2: h2, H3: h3, H3WithProfiles: h3Profiles}, rows}));
