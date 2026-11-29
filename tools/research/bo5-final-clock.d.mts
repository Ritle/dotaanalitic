import type {Db} from '../../packages/db/dist/index.js';

export interface FinalClockScope {
  fixture: {editionId: string; matchId: string; stageId: string; teamIds: string[]; scheduledAt: string};
  editionName: string;
  league: string;
  node: number;
  feeders: Array<{route: string; node: number}>;
  scheduleSha: string;
  gridSha: string;
  gridFetchedAt: string;
}

export interface ClockEvidence {
  panda: unknown;
  grid: unknown;
  maps: unknown[];
  sources: {panda: {fetchedAt: string}; valve?: {fetchedAt: string}; openDota?: {fetchedAt: string}};
}

export function loadClockScopes(): Promise<FinalClockScope[]>;
export function captureEvidence(scope: FinalClockScope, cachedGridPath?: string, options?: {
  db?: Db; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; skipUnusedGrid?: boolean;
}): Promise<ClockEvidence>;
export function validateSources(scope: FinalClockScope, evidence: ClockEvidence): void;
export function review(scope: FinalClockScope, evidence: ClockEvidence): {
  status: 'unavailable'; reason: string;
} | {
  status: 'verified'; firstMap: string; firstMapAt: string; nativeSeries: string;
};
