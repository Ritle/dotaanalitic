import {sql,type Db} from '../index.js';
import {FreshPageScheduleTargetRepository} from '../schedule-page-freshness.js';
import {registryHash,registrySha} from '../v1-registry.js';
import {SeriesJournalSnapshotSchema,type SeriesJournalSnapshot} from '../../../contracts/dist/series/journal.js';
import {scheduledSeriesReadiness} from '../../../contracts/dist/series/forecast.js';

type Stored={id:string;revision:number;provider_match_id:string;snapshot_text:string;snapshot_sha256:string};
const columns=sql`j.id::text,j.revision,j.provider_match_id::text,j.snapshot_text,j.snapshot_sha256`;
const pageSize=50;

function entry(row:Stored) {
  if(registrySha(row.snapshot_text)!==row.snapshot_sha256) throw Error('series_journal_integrity');
  const snapshot=SeriesJournalSnapshotSchema.parse(JSON.parse(row.snapshot_text));
  if(snapshot.providerMatchId!==row.provider_match_id) throw Error('series_journal_integrity');
  return {id:row.id,revision:row.revision,snapshot,countsInMetrics:false as const};
}

// Retrieval clocks and display names are retained as provenance, but a refetch
// of identical scheduling and catalogue facts is the same unavailable attempt.
function comparable(s:SeriesJournalSnapshot) {
  const team=(t:typeof s.teamA)=>[t.providerTeamId,t.catalogueBindingId,t.roleTemplateId];
  return registryHash([s.scheduledAt,team(s.teamA),team(s.teamB),s.reasons]);
}

export class SeriesJournalConflict extends Error {
  constructor(readonly code:'REQUEST_REUSED'|'REVISION_CHANGED'|'TARGET_CHANGED'|'TARGET_UNAVAILABLE',
    readonly currentRevision:number) {super(code);}
}

export class SeriesJournalRepository {
  private readonly schedule:FreshPageScheduleTargetRepository;
  constructor(private readonly db:Db) {this.schedule=new FreshPageScheduleTargetRepository(db);}

  // One owner's journal is small. Serializing appends also makes the identity
  // watermark safe for pagination: an earlier id cannot commit after the first page.
  async record(owner:string,matchId:string,request:{requestId:string;baseRevision:number}) {
    return this.db.transaction().execute(async tx=>{
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('bo3-journal:' || ${owner}::uuid::text,0))`.execute(tx);
      const replay=(await sql<Stored & {base_revision:number}>`SELECT ${columns},r.base_revision
        FROM series_journal_requests r JOIN series_journal_revisions j USING(owner_user_id,provider_match_id,revision)
        WHERE r.owner_user_id=${owner}::uuid AND r.request_id=${request.requestId}::uuid`.execute(tx)).rows[0];
      if(replay) {
        if(replay.provider_match_id!==matchId || replay.base_revision!==request.baseRevision)
          throw new SeriesJournalConflict('REQUEST_REUSED',replay.revision);
        return entry(replay);
      }
      const last=(await sql<Stored>`SELECT ${columns} FROM series_journal_revisions j
        WHERE owner_user_id=${owner}::uuid AND provider_match_id=${matchId} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
      const previous=last && entry(last), revision=previous?.revision ?? 0;
      const preview=await this.schedule.preview(matchId,tx);
      const {observation,checkedAt}=preview, m=observation.match;
      if(!preview.eligible || m.seriesBestOf!==3 || !m.eventSeries || !m.scheduledAt || m.opponents.length!==2)
        throw new SeriesJournalConflict('TARGET_UNAVAILABLE',revision);
      const teams=[...m.opponents];
      if(previous) {
        const p=previous.snapshot;
        if(p.leagueId!==m.league.providerLeagueId || p.editionId!==m.eventSeries.providerEventSeriesId ||
          p.tournamentId!==m.tournament.providerTournamentId ||
          ![p.teamA,p.teamB].every(t=>teams.some(team=>team.providerTeamId===t.providerTeamId)))
          throw new SeriesJournalConflict('TARGET_CHANGED',revision);
        if(teams[0]!.providerTeamId!==p.teamA.providerTeamId) teams.reverse();
      }
      const refs=(await sql<{provider_id:string;binding_id:string;template_id:string|null}>`
        SELECT DISTINCT ON (b.provider_team_id) b.provider_team_id::text AS provider_id,b.id::text AS binding_id,
          (SELECT t.id::text FROM owner_lineup_templates t WHERE t.team_id=b.team_id AND t.confirmed_at<=${checkedAt}
           AND (t.request->'scope' IS NULL OR t.request->'scope'=jsonb_build_object('tournamentId',${m.tournament.providerTournamentId}::text,'providerTeamId',b.provider_team_id::text,'bindingRevision',b.revision))
           ORDER BY (t.request->'scope' IS NOT NULL) DESC,t.revision DESC LIMIT 1) AS template_id
        FROM expected_roster_catalogue_bindings b WHERE b.owner_user_id=${owner}::uuid
          AND b.provider_team_id IN (${teams[0]!.providerTeamId},${teams[1]!.providerTeamId}) AND b.recorded_at<=${checkedAt}
          AND (b.binding#>>'{source,tournamentId}' IS NULL OR b.binding#>>'{source,tournamentId}'=${m.tournament.providerTournamentId})
        ORDER BY b.provider_team_id,(b.binding#>>'{source,tournamentId}' IS NOT NULL) DESC,b.revision DESC`.execute(tx)).rows;
      const withRefs=(team:typeof teams[number])=>{
        const ref=refs.find(r=>r.provider_id===team.providerTeamId);
        return {...team,catalogueBindingId:ref?.binding_id??null,roleTemplateId:ref?.template_id??null};
      };
      const snapshot=SeriesJournalSnapshotSchema.parse({...scheduledSeriesReadiness(observation,checkedAt,preview.reasons),
        leagueId:m.league.providerLeagueId,editionId:m.eventSeries.providerEventSeriesId,tournamentId:m.tournament.providerTournamentId,
        teamA:withRefs(teams[0]!),teamB:withRefs(teams[1]!)});
      let saved=previous;
      if(!saved || comparable(saved.snapshot)!==comparable(snapshot)) {
        if(revision!==request.baseRevision) throw new SeriesJournalConflict('REVISION_CHANGED',revision);
        const bytes=JSON.stringify(snapshot);
        const inserted=await sql<Stored>`INSERT INTO series_journal_revisions AS j
          (owner_user_id,provider_match_id,revision,snapshot_text,snapshot_sha256)
          VALUES(${owner}::uuid,${matchId},${revision+1},${bytes},${registrySha(bytes)}) RETURNING ${columns}`.execute(tx);
        saved=entry(inserted.rows[0]!);
      }
      await sql`INSERT INTO series_journal_requests(owner_user_id,request_id,provider_match_id,revision,base_revision)
        VALUES(${owner}::uuid,${request.requestId}::uuid,${matchId},${saved.revision},${request.baseRevision})`.execute(tx);
      return saved;
    });
  }

  async latest(owner:string,matchId:string) {
    const {rows} = await sql<Stored>`SELECT ${columns} FROM series_journal_revisions j
      WHERE owner_user_id=${owner}::uuid AND provider_match_id=${matchId}::bigint
      ORDER BY revision DESC LIMIT 1`.execute(this.db);
    return rows[0] && entry(rows[0]);
  }

  async list(owner:string,cursor?:{asOf:string;before:string}) {
    const rows=(await sql<Stored>`WITH latest AS (
      SELECT max(id) AS id FROM series_journal_revisions WHERE owner_user_id=${owner}::uuid
        ${cursor?sql`AND id<=${cursor.asOf}::bigint`:sql``} GROUP BY provider_match_id)
      SELECT ${columns} FROM latest JOIN series_journal_revisions j USING(id)
      ${cursor?sql`WHERE j.id<${cursor.before}::bigint`:sql``}
      ORDER BY j.id DESC LIMIT ${pageSize+1}`.execute(this.db)).rows;
    const items=rows.slice(0,pageSize).map(entry);
    return {items,nextCursor:rows.length>pageSize?{asOf:cursor?.asOf??items[0]!.id,before:items[pageSize-1]!.id}:null};
  }

  async history(owner:string,matchId:string,asOf?:string,before?:number) {
    const rows=(await sql<Stored>`SELECT ${columns} FROM series_journal_revisions j
      WHERE owner_user_id=${owner}::uuid AND provider_match_id=${matchId}
      ${asOf?sql`AND j.id<=${asOf}::bigint`:sql``}
      ${before?sql`AND revision<${before}`:sql``} ORDER BY revision DESC LIMIT ${pageSize+1}`.execute(this.db)).rows;
    const items=rows.slice(0,pageSize).map(entry);
    return {items,nextBeforeRevision:rows.length>pageSize?items[pageSize-1]!.revision:null};
  }
}
