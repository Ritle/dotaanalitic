-- Server-owned decisions are deliberately outside mirrored public tables.
-- Installing this schema does not switch any application reader or writer.
CREATE SCHEMA preparation_authority;
REVOKE ALL ON SCHEMA preparation_authority FROM PUBLIC;

CREATE TABLE preparation_authority.decisions (
  owner_id uuid NOT NULL,
  tournament_id bigint NOT NULL CHECK (tournament_id > 0),
  provider_team_id bigint NOT NULL CHECK (provider_team_id > 0),
  revision integer NOT NULL CHECK (revision > 0),
  origin text NOT NULL CHECK (origin IN ('owner','automatic')),
  selection jsonb NOT NULL CHECK (jsonb_typeof(selection)='object' AND selection ? 'players' AND jsonb_typeof(selection->'players')='array' AND jsonb_array_length(selection->'players')=5),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id,tournament_id,provider_team_id,revision)
);
CREATE TABLE preparation_authority.heads (
  owner_id uuid NOT NULL,
  tournament_id bigint NOT NULL,
  provider_team_id bigint NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (owner_id,tournament_id,provider_team_id),
  FOREIGN KEY (owner_id,tournament_id,provider_team_id,revision)
    REFERENCES preparation_authority.decisions(owner_id,tournament_id,provider_team_id,revision)
);
CREATE TABLE preparation_authority.requests (
  owner_id uuid NOT NULL,
  request_id uuid NOT NULL,
  tournament_id bigint NOT NULL,
  provider_team_id bigint NOT NULL,
  revision integer NOT NULL,
  command jsonb NOT NULL CHECK (jsonb_typeof(command)='object'),
  outcome text NOT NULL CHECK (outcome IN ('saved','unchanged')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id,request_id),
  FOREIGN KEY (owner_id,tournament_id,provider_team_id,revision)
    REFERENCES preparation_authority.decisions(owner_id,tournament_id,provider_team_id,revision)
);
CREATE TRIGGER preparation_decisions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON preparation_authority.decisions FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
CREATE TRIGGER preparation_requests_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON preparation_authority.requests FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
REVOKE ALL ON ALL TABLES IN SCHEMA preparation_authority FROM PUBLIC;
