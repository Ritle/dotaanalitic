type Teams = readonly [string | null, string | null];
type Period = {startMs: number; endMs: number};
type Fixture = {providerMatchId: string; scopeId: string | null; teams: Teams; period: Period};

export type LocalSeriesCandidate = {
  seriesId: string;
  // Common reviewed competition stage; an OpenDota league ID alone is insufficient.
  scopeId: string | null;
  teams: Teams;
  bestOf: number | null;
  // Full verified series interval. A partial map list cannot establish its extent.
  period: Period | null;
};

export type Bo3SelectionInput = {
  fixture: Fixture;
  candidates: readonly LocalSeriesCandidate[];
  // An independently reviewed inventory, scoped to the pair, stage and time span.
  coverage: {scopeId: string; teams: Teams; period: Period; evidenceRef: string; seriesIds: readonly string[]} | null;
  // All accepted links touching this fixture or any candidate in the journal's scope.
  bindings: readonly {providerMatchId: string; seriesId: string; source: 'direct' | 'first_map'}[];
};

type Reason = 'TEAM_MAPPING_MISSING' | 'SCOPE_MAPPING_MISSING' | 'FIXTURE_TIME_UNKNOWN'
  | 'SEARCH_INCOMPLETE' | 'CANDIDATE_INCOMPLETE' | 'AMBIGUOUS_SERIES' | 'NO_MATCHING_SERIES'
  | 'CANDIDATE_CONFLICT' | 'BINDING_CONFLICT';
type Selection =
  | {status: 'selected'; seriesId: string; basis: 'direct' | 'inventory'}
  | {status: 'unresolved'; reason: Reason};

function unresolved(reason: Reason): Selection {
  return {status: 'unresolved', reason};
}

function validPeriod(period: Period | null): period is Period {
  return period !== null && Number.isFinite(period.startMs) && Number.isFinite(period.endMs)
    && period.startMs < period.endMs;
}

function completePair(teams: Teams) {
  return Boolean(teams[0] && teams[1] && teams[0] !== teams[1]);
}

function candidateMatch(fixture: Fixture, candidate: LocalSeriesCandidate) {
  if ((candidate.scopeId !== null && candidate.scopeId !== fixture.scopeId)
    || (candidate.bestOf !== null && candidate.bestOf !== 3)
    || candidate.teams.some(id => id !== null && !fixture.teams.includes(id))) return 'excluded';

  const period = candidate.period;
  if (validPeriod(period) && (period.endMs <= fixture.period.startMs || period.startMs >= fixture.period.endMs))
    return 'excluded';
  if (!validPeriod(period) || !completePair(candidate.teams) || !candidate.scopeId || candidate.bestOf === null)
    return 'incomplete';
  return 'match';
}

// Selects an identity only. Verification of each numbered map and its winner follows separately.
export function selectBo3Series({fixture, candidates, coverage, bindings}: Bo3SelectionInput): Selection {
  if (!completePair(fixture.teams)) return unresolved('TEAM_MAPPING_MISSING');
  if (!fixture.scopeId) return unresolved('SCOPE_MAPPING_MISSING');
  if (!validPeriod(fixture.period)) return unresolved('FIXTURE_TIME_UNKNOWN');

  const ownLinks = bindings.filter(link => link.providerMatchId === fixture.providerMatchId);
  if (new Set(ownLinks.map(link => link.seriesId)).size > 1) return unresolved('BINDING_CONFLICT');
  const direct = ownLinks.find(link => link.source === 'direct');
  const relevant = direct ? candidates.filter(c => c.seriesId === direct.seriesId) : candidates;
  const localIds = new Set(relevant.map(c => c.seriesId));
  if (localIds.size !== relevant.length) return unresolved('CANDIDATE_CONFLICT');

  const possible = relevant.map(c => ({id: c.seriesId, match: candidateMatch(fixture, c)}))
    .filter(c => c.match !== 'excluded');
  if (direct) {
    if (!localIds.has(direct.seriesId)) return unresolved('CANDIDATE_INCOMPLETE');
    if (!possible.length) return unresolved('BINDING_CONFLICT');
  } else {
    if (!coverage?.evidenceRef.trim() || coverage.scopeId !== fixture.scopeId
      || !completePair(coverage.teams) || !coverage.teams.every(id => fixture.teams.includes(id))
      || !validPeriod(coverage.period) || coverage.period.startMs > fixture.period.startMs
      || coverage.period.endMs < fixture.period.endMs) return unresolved('SEARCH_INCOMPLETE');

    const listedIds = new Set(coverage.seriesIds);
    if (coverage.seriesIds.some(id => !localIds.has(id)) || possible.some(c => !listedIds.has(c.id)))
      return unresolved('SEARCH_INCOMPLETE');
    if (!possible.length) return unresolved('NO_MATCHING_SERIES');
    if (possible.length > 1) return unresolved('AMBIGUOUS_SERIES');
  }

  const selected = possible[0]!;
  if (ownLinks.some(link => link.seriesId !== selected.id)
    || bindings.some(link => link.seriesId === selected.id && link.providerMatchId !== fixture.providerMatchId))
    return unresolved('BINDING_CONFLICT');
  if (selected.match === 'incomplete') return unresolved('CANDIDATE_INCOMPLETE');
  return {status: 'selected', seriesId: selected.id, basis: direct ? 'direct' : 'inventory'};
}
