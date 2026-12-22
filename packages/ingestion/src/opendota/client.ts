import { createHash } from 'node:crypto';
import { z } from 'zod';
import {roleProjectionEndpoint,RoleProjectionSchema} from './role-projection.js';
import { EvaluationDiscoveryRowsSchema } from '@dota/contracts';
import { MatchSchema, MatchSourceSchema, HeroesSchema, LeaguesSchema, PlayerSchema, ProMatchesSchema, ProPlayersSchema, ProviderIdSchema, TeamPlayersSchema, TeamMatchesSchema, TeamSchema } from './schemas.js';

export const OPENDOTA_ADAPTER_VERSION = 'opendota-provider-v2';
export type ProviderErrorCode = 'invalid_configuration' | 'invalid_id' | 'request_budget_exhausted'
  | 'source_rate_limited' | 'source_http_error' | 'source_timeout' | 'source_network_error'
  | 'source_response_too_large' | 'source_invalid_json' | 'source_schema_invalid' | 'source_id_mismatch';

export class OpenDotaError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    readonly endpoint: string | null = null,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
    readonly fields: readonly string[] = []
  ) {
    super(`Источник OpenDota недоступен: ${code}`);
    this.name = 'OpenDotaError';
  }
}

export interface ProviderObservation<T> {
  readonly data: T;
  // Internal evidence only. Callers must not log this or expose it in reports.
  readonly rawBody: string;
  readonly source: {
    readonly provider: 'opendota';
    readonly adapterVersion: string;
    readonly endpoint: string;
    readonly fetchedAt: string;
    readonly knownAt: null;
    readonly payloadSha256: string;
    readonly attempts: number;
    readonly rateLimitRemaining: { readonly minute: number | null; readonly day: number | null; readonly month: number | null };
  };
}

const OptionsSchema = z.object({
  baseUrl: z.literal('https://api.opendota.com/api').default('https://api.opendota.com/api'),
  apiKey: z.string().optional(),
  requestsPerMinute: z.number().int().min(1).max(45).default(45),
  // This is an attempt budget for one client/run, NOT durable monthly accounting.
  maxRequests: z.number().int().min(1).max(200).default(25),
  attempts: z.number().int().min(1).max(3).default(3),
  timeoutMs: z.number().int().min(1).max(60000).default(15000),
  maxWaitMs: z.number().int().min(0).max(60000).default(30000),
  maxResponseBytes: z.number().int().min(1).max(16 * 1024 * 1024).default(8 * 1024 * 1024)
});
type Options = Omit<z.input<typeof OptionsSchema>, 'baseUrl'> & { baseUrl?: string };
export interface ProviderBudget {
  beforeRequest(): Promise<void>;
  observe(status: number, retryAfterMs: number | null, remaining: { minute: number | null; day: number | null; month: number | null }): Promise<void>;
}
interface Dependencies {
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  budget?: ProviderBudget;
  signal?: AbortSignal;
}

export function retryAfterMilliseconds(value: string | null, now: number): number | null {
  if (value === null) return null;
  if (/^\d+$/.test(value.trim())) {
    const ms = Number(value) * 1000;
    return Number.isSafeInteger(ms) ? ms : null;
  }
  if (/^[+-]?\d/.test(value.trim())) return null;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export class OpenDotaClient {
  private readonly options: z.infer<typeof OptionsSchema>;
  private readonly fetcher: NonNullable<Dependencies['fetch']>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private tail = Promise.resolve();
  private nextRequestAt = 0;
  private retryAt = 0;
  private used = 0;
  private readonly httpStatuses: Record<string, number> = {};
  private readonly transportErrors: Record<string, number> = {};
  private readonly budget: ProviderBudget | undefined;
  private readonly signal: AbortSignal | undefined;

  constructor(options: Options = {}, dependencies: Dependencies = {}) {
    const parsed = OptionsSchema.safeParse(options);
    if (!parsed.success) throw new OpenDotaError('invalid_configuration');
    this.options = parsed.data;
    this.fetcher = dependencies.fetch ?? globalThis.fetch;
    this.now = dependencies.now ?? Date.now;
    this.sleep = dependencies.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.random = dependencies.random ?? Math.random;
    this.budget = dependencies.budget;
    this.signal = dependencies.signal;
  }

  get requestsUsed() { return this.used; }
  get requestStats() { return { attempts: this.used, httpStatuses: { ...this.httpStatuses }, transportErrors: { ...this.transportErrors } }; }
  getProMatches() { return this.request('/proMatches', ProMatchesSchema); }
  /** Check tournament identifiers against played pairs, without outcomes or individual accounts. */
  getTournamentPairIndex(fromAt:string,cutoffAt:string) {
    const start=Math.ceil(Date.parse(z.iso.datetime().parse(fromAt))/1000);
    const end=Math.floor(Date.parse(z.iso.datetime().parse(cutoffAt))/1000);
    if(start>=end||end-start>10*86400)throw new OpenDotaError('invalid_configuration');
    const query=`SELECT m.match_id::text,m.leagueid::text,m.start_time,m.radiant_team_id::text,m.dire_team_id::text,
      r.name radiant_name,d.name dire_name,l.name league_name,l.tier
      FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid
      LEFT JOIN teams r ON r.team_id=m.radiant_team_id LEFT JOIN teams d ON d.team_id=m.dire_team_id
      WHERE m.leagueid>0 AND m.start_time>=${start} AND m.start_time<${end}
        AND m.duration>0 AND m.start_time+m.duration<${end}
        AND m.radiant_team_id>0 AND m.dire_team_id>0 AND m.radiant_team_id<>m.dire_team_id
      ORDER BY m.start_time DESC,m.match_id DESC LIMIT 1001`;
    const label=z.string().max(256).nullable();
    const row=z.object({match_id:ProviderIdSchema,leagueid:ProviderIdSchema,start_time:z.number().int().min(start).lt(end),
      radiant_team_id:ProviderIdSchema,dire_team_id:ProviderIdSchema,radiant_name:label,dire_name:label,
      league_name:label,tier:z.string().max(40).nullable()}).strict().refine(m=>m.radiant_team_id!==m.dire_team_id);
    return this.request('/explorer?'+new URLSearchParams({sql:query}),z.object({
      err:z.null(),rowCount:z.number().int(),rows:z.array(row).max(1000)
    }).refine(r=>r.rows.length===r.rowCount&&new Set(r.rows.map(m=>m.match_id)).size===r.rows.length));
  }
  /** Roster review only. No result, performance or draft order is requested. */
  getTournamentMapRosters(leagueId:string,known:readonly string[],cutoffAt:string,fromAt?:string,allowed?:readonly string[]) {
    const league=ProviderIdSchema.parse(leagueId);
    const ids=z.array(ProviderIdSchema).max(100).parse(known);
    const scope=z.array(ProviderIdSchema).min(1).max(100).optional().parse(allowed);
    // The pair index already bounds the full request. Unscoped discovery stays paginated.
    const pageSize=scope?.length??50;
    const end=Math.floor(Date.parse(z.iso.datetime().parse(cutoffAt))/1000);
    const start=fromAt===undefined?end-2592000:
      Math.max(end-2592000,Math.ceil(Date.parse(z.iso.datetime().parse(fromAt))/1000));
    if(start>=end)throw new OpenDotaError('invalid_configuration');
    const query=`WITH recent AS (
      SELECT match_id,leagueid,start_time,radiant_team_id,dire_team_id FROM matches
      WHERE leagueid=${league} AND start_time>=${start} AND duration>0 AND start_time+duration<${end}
        AND radiant_win IS NOT NULL AND radiant_team_id>0 AND dire_team_id>0 AND radiant_team_id<>dire_team_id
        ${scope?'AND match_id IN ('+scope.join(',')+')':''}
      ORDER BY start_time DESC,match_id DESC LIMIT 100
    ), missing AS (SELECT * FROM recent ${ids.length?'WHERE match_id NOT IN ('+ids.join(',')+')':''}
      ORDER BY start_time DESC,match_id DESC LIMIT ${pageSize})
    SELECT m.match_id::text,m.leagueid::text,m.start_time,m.radiant_team_id::text,m.dire_team_id::text,
      r.name radiant_name,d.name dire_name,p.player_slot,p.account_id::text,p.hero_id,a.name
    FROM missing m JOIN player_matches p USING(match_id)
    LEFT JOIN teams r ON r.team_id=m.radiant_team_id LEFT JOIN teams d ON d.team_id=m.dire_team_id
    LEFT JOIN notable_players a ON a.account_id=p.account_id ORDER BY m.start_time DESC,m.match_id,p.player_slot`;
    const label=z.string().max(256).nullable();
    const row=z.object({match_id:ProviderIdSchema,leagueid:z.literal(league),start_time:z.number().int().min(start).lt(end),
      radiant_team_id:ProviderIdSchema,dire_team_id:ProviderIdSchema,radiant_name:label,dire_name:label,
      player_slot:z.number().int(),account_id:z.string().max(20).nullable(),hero_id:z.number().int().nullable(),name:label}).strict();
    return this.request('/explorer?'+new URLSearchParams({sql:query}),z.object({
      err:z.null(),rowCount:z.number().int(),rows:z.array(row).max(pageSize*10)
    }).refine(r=>r.rows.length===r.rowCount&&(!scope||r.rows.every(m=>scope.includes(m.match_id)))));
  }
  getProRoleProjection(teamId:string,mapIds:readonly string[],cutoffAt:string){
    return this.request(roleProjectionEndpoint(teamId,mapIds,cutoffAt),RoleProjectionSchema);
  }
  /** Descriptive discovery only. No scores, winners or post-game metrics cross the boundary. */
  getProHistoryIndex(accounts:readonly string[],cutoffAt:string) {
    const ids=z.array(z.string().regex(/^[1-9]\d{0,9}$/).refine(id=>BigInt(id)<=4294967295n)).min(1).max(50).parse(accounts);
    if(new Set(ids).size!==ids.length)throw new OpenDotaError('invalid_id');
    const end=Math.floor(Date.parse(z.iso.datetime().parse(cutoffAt))/1000);
    const query=`SELECT a.account_id::text,h.* FROM (VALUES ${ids.map(id=>'('+id+'::bigint)').join(',')}) a(account_id)
      CROSS JOIN LATERAL (SELECT m.match_id::text,m.start_time,m.leagueid::text,p.player_slot,l.tier
      FROM player_matches p JOIN matches m ON m.match_id=p.match_id JOIN leagues l ON l.leagueid=m.leagueid
      WHERE p.account_id=a.account_id AND l.tier IN ('professional','premium') AND m.duration>0
      AND m.start_time>=${end-2592000} AND m.start_time+m.duration<${end}
      ORDER BY m.start_time DESC,m.match_id DESC LIMIT 60) h`;
    const row=z.object({account_id:ProviderIdSchema,match_id:ProviderIdSchema,leagueid:ProviderIdSchema,
      tier:z.enum(['professional','premium']),player_slot:z.number().int().refine(n=>n>=0&&n<=4||n>=128&&n<=132),
      start_time:z.number().int().min(end-2592000).lt(end)}).strict();
    return this.request('/explorer?'+new URLSearchParams({sql:query}),z.object({err:z.null(),rows:z.array(row).max(ids.length*60)}));
  }
  getProMatchDiscovery(lessThanMatchId?: string) {
    return this.request('/proMatches' + (lessThanMatchId === undefined ? '' : `?less_than_match_id=${this.id(lessThanMatchId)}`), EvaluationDiscoveryRowsSchema);
  }
  getLeagueMatchDiscovery(id: string) { return this.request(`/leagues/${this.id(id)}/matches`, EvaluationDiscoveryRowsSchema); }
  getProPlayers() { return this.request('/proPlayers', ProPlayersSchema); }
  getLeagueMatches(id: string) { return this.request(`/leagues/${this.id(id)}/matches`, ProMatchesSchema); }
  getHeroes() { return this.request('/heroes', HeroesSchema); }
  getLeagues() { return this.request('/leagues', LeaguesSchema); }
  async getMatchSource(id: string) {
    const expected = this.id(id);
    const result = await this.request(`/matches/${expected}`, MatchSourceSchema);
    if (result.data.match_id !== expected) throw new OpenDotaError('source_id_mismatch', result.source.endpoint);
    return result;
  }
  async getMatch(id: string) {
    const expected = this.id(id);
    const result = await this.request(`/matches/${expected}`, MatchSchema);
    if (result.data.match_id !== expected) throw new OpenDotaError('source_id_mismatch', result.source.endpoint);
    return result;
  }
  async getTeam(id: string) {
    const expected = this.id(id);
    const result = await this.request(`/teams/${expected}`, TeamSchema);
    if (result.data.team_id !== expected) throw new OpenDotaError('source_id_mismatch', result.source.endpoint);
    return result;
  }
  getTeamPlayers(id: string) { return this.request(`/teams/${this.id(id)}/players`, TeamPlayersSchema); }
  getTeamMatches(id: string) { return this.request(`/teams/${this.id(id)}/matches`, TeamMatchesSchema); }
  async getPlayer(id: string) {
    const expected = this.id(id);
    if (BigInt(expected) > 4294967295n) throw new OpenDotaError('invalid_id');
    const result = await this.request(`/players/${expected}`, PlayerSchema);
    const actual = result.data.profile?.account_id;
    if (actual != null && actual !== expected) throw new OpenDotaError('source_id_mismatch', result.source.endpoint);
    return result;
  }

  private id(value: string) {
    const parsed = ProviderIdSchema.safeParse(value);
    if (!parsed.success) throw new OpenDotaError('invalid_id');
    return parsed.data;
  }

  private request<T>(endpoint: string, schema: z.ZodType<T>): Promise<ProviderObservation<T>> {
    const operation = this.tail.then(() => this.perform(endpoint, schema));
    this.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async perform<T>(endpoint: string, schema: z.ZodType<T>): Promise<ProviderObservation<T>> {
    for (let attempt = 1; attempt <= this.options.attempts; attempt++) {
      if(this.signal?.aborted)throw new OpenDotaError('source_network_error',endpoint);
      if (this.used >= this.options.maxRequests) throw new OpenDotaError('request_budget_exhausted', endpoint);
      const providerWait = Math.max(0, this.retryAt - this.now());
      if (providerWait > this.options.maxWaitMs) throw new OpenDotaError('source_rate_limited', endpoint, null, providerWait);
      const wait = Math.max(0, this.nextRequestAt - this.now(), providerWait);
      if (wait) await this.sleep(wait);
      await this.budget?.beforeRequest();
      this.nextRequestAt = this.now() + Math.ceil(60000 / this.options.requestsPerMinute);
      this.used++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
      let retry: OpenDotaError | null = null;
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`;
        const response = await this.fetcher(new URL(this.options.baseUrl + endpoint), {
          method: 'GET', headers, signal: this.signal?AbortSignal.any([controller.signal,this.signal]):controller.signal, redirect: 'error'
        });
        this.httpStatuses[String(response.status)] = (this.httpStatuses[String(response.status)] ?? 0) + 1;
        const remaining = (period: string) => {
          const value = response.headers.get(`x-rate-limit-remaining-${period}`);
          return value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
        };
        const rateLimitRemaining = { minute: remaining('minute'), day: remaining('day'), month: remaining('month') };
        await this.budget?.observe(response.status,
          retryAfterMilliseconds(response.headers.get('retry-after'), this.now()), rateLimitRemaining);
        if (!response.ok) {
          const retryAfter = retryAfterMilliseconds(response.headers.get('retry-after'), this.now());
          const code = response.status === 429 ? 'source_rate_limited' : 'source_http_error';
          const error = new OpenDotaError(code, endpoint, response.status, retryAfter);
          await response.body?.cancel();
          if (response.status !== 429 && response.status < 500) throw error;
          retry = error;
        } else {
          const body = await this.readBody(response, this.signal?AbortSignal.any([controller.signal,this.signal]):controller.signal, endpoint);
          let payload: unknown;
          let rawBody: string;
          try {
            rawBody = new TextDecoder('utf-8', { fatal: true }).decode(body);
            payload = JSON.parse(rawBody);
          } catch { throw new OpenDotaError('source_invalid_json', endpoint); }
          const parsed = schema.safeParse(payload);
          if (!parsed.success) {
            throw new OpenDotaError('source_schema_invalid', endpoint, null, null,
              parsed.error.issues.slice(0, 10).map(issue => issue.path.join('.')));
          }
          return { data: parsed.data, rawBody, source: {
            provider: 'opendota', adapterVersion: OPENDOTA_ADAPTER_VERSION, endpoint,
            fetchedAt: new Date(this.now()).toISOString(), knownAt: null,
            payloadSha256: createHash('sha256').update(body).digest('hex'), attempts: attempt,
            rateLimitRemaining
          } };
        }
      } catch (error) {
        if (error instanceof OpenDotaError) throw error;
        // Provider/network error text may contain URLs or credentials. Never echo it.
        const code = controller.signal.aborted ? 'source_timeout' : 'source_network_error';
        this.transportErrors[code] = (this.transportErrors[code] ?? 0) + 1;
        retry = new OpenDotaError(code, endpoint);
      } finally { clearTimeout(timer); }

      if (retry === null) throw new OpenDotaError('source_network_error', endpoint);
      const backoff = Math.ceil(500 * 2 ** (attempt - 1) + this.random() * 250);
      const delay = Math.max(backoff, retry.retryAfterMs ?? 0);
      this.retryAt = Math.max(this.retryAt, this.now() + delay);
      if (attempt === this.options.attempts || delay > this.options.maxWaitMs) throw retry;
    }
    throw new OpenDotaError('source_network_error', endpoint);
  }

  private async readBody(response: Response, signal: AbortSignal, endpoint: string): Promise<Buffer> {
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > this.options.maxResponseBytes) throw new OpenDotaError('source_response_too_large', endpoint);
        chunks.push(chunk.value);
      }
      return Buffer.concat(chunks);
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  }
}
