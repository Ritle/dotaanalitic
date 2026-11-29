-- A schedule receipt may announce a grand final before either opponent is known.
CREATE TABLE bo5_final_watches (
  match_id bigint PRIMARY KEY,
  tournament_id bigint NOT NULL,
  scheduled_at timestamptz,
  eligible boolean NOT NULL,
  announced_ids jsonb NOT NULL,
  schedule_sha char(64) NOT NULL,
  schedule_fetched_at timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL DEFAULT '-infinity',
  last_status text
);
CREATE INDEX bo5_final_watches_due ON bo5_final_watches(next_check_at,scheduled_at) WHERE eligible;

CREATE TABLE bo5_finalist_observations (
  match_id bigint PRIMARY KEY REFERENCES bo5_final_watches,
  tournament_id bigint NOT NULL,
  upper_match_id bigint NOT NULL,
  lower_match_id bigint NOT NULL,
  upper_team_id bigint NOT NULL,
  lower_team_id bigint NOT NULL,
  scheduled_at timestamptz NOT NULL,
  schedule_sha char(64) NOT NULL,
  bracket_endpoint text NOT NULL,
  bracket_sha char(64) NOT NULL,
  bracket_evidence jsonb NOT NULL CHECK (jsonb_typeof(bracket_evidence)='object'),
  bracket_fetched_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (upper_match_id <> lower_match_id AND upper_team_id <> lower_team_id),
  CHECK (bracket_fetched_at <= recorded_at AND recorded_at < scheduled_at)
);
CREATE TRIGGER bo5_finalist_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo5_finalist_observations
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();

CREATE FUNCTION index_bo5_schedule(snapshot text, snapshot_hash text, digest_value text, fetched timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE m jsonb; page jsonb;
BEGIN
  IF encode(sha256(convert_to(snapshot,'UTF8')),'hex')<>snapshot_hash OR NOT (snapshot IS JSON OBJECT) THEN RETURN; END IF;
  page:=snapshot::jsonb;
  IF jsonb_typeof(page->'data') IS DISTINCT FROM 'array' OR
    page#>>'{source,payloadSha256}' IS DISTINCT FROM digest_value THEN RETURN; END IF;
  FOR m IN SELECT value FROM jsonb_array_elements(page->'data') ORDER BY value->>'providerMatchId' LOOP
    IF NOT coalesce(pg_input_is_valid(m->>'providerMatchId','bigint') AND
      pg_input_is_valid(m#>>'{tournament,providerTournamentId}','bigint'),false) OR
      (m->>'scheduledAt' IS NOT NULL AND NOT pg_input_is_valid(m->>'scheduledAt','timestamptz')) THEN CONTINUE; END IF;
    IF m->>'seriesBestOf' = '5' AND m->>'name' ~* '^grand final\y' OR
       EXISTS (SELECT 1 FROM bo5_final_watches WHERE match_id=(m->>'providerMatchId')::bigint) THEN
      INSERT INTO bo5_final_watches AS w
        (match_id,tournament_id,scheduled_at,eligible,announced_ids,schedule_sha,schedule_fetched_at)
      VALUES ((m->>'providerMatchId')::bigint,(m#>>'{tournament,providerTournamentId}')::bigint,
        (m->>'scheduledAt')::timestamptz,coalesce(m->>'seriesBestOf'='5' AND m->>'name' ~* '^grand final\y'
        AND m->>'status'='not_started',false),
        jsonb_path_query_array(m,'$.opponents[*].providerTeamId'),digest_value,fetched)
      ON CONFLICT (match_id) DO UPDATE SET tournament_id=excluded.tournament_id, scheduled_at=excluded.scheduled_at,
        eligible=excluded.eligible, announced_ids=excluded.announced_ids, schedule_sha=excluded.schedule_sha,
        schedule_fetched_at=excluded.schedule_fetched_at WHERE excluded.schedule_fetched_at>w.schedule_fetched_at;
    END IF;
  END LOOP;
END $$;
CREATE FUNCTION watch_bo5_schedule_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM index_bo5_schedule(NEW.snapshot_text,NEW.snapshot_sha256,NEW.source_payload_sha256,NEW.source_fetched_at);
  RETURN NEW;
END $$;
CREATE TRIGGER bo5_schedule_first AFTER INSERT ON upcoming_source_observations
  FOR EACH ROW WHEN (NEW.cache_key='schedule') EXECUTE FUNCTION watch_bo5_schedule_receipt();
CREATE TRIGGER bo5_schedule_page AFTER INSERT ON upcoming_page_observations
  FOR EACH ROW EXECUTE FUNCTION watch_bo5_schedule_receipt();

-- Replay existing receipts once so already announced finals survive cache rotation.
SELECT index_bo5_schedule(snapshot_text,snapshot_sha256,source_payload_sha256,source_fetched_at)
FROM forecast_schedule_observations_v2 ORDER BY source_fetched_at,recorded_at,id;
