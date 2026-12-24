-- Separate expected participants, never a provider player identity association.
CREATE TABLE preparation_authority.account_five_selections (
 tournament_id bigint NOT NULL CHECK(tournament_id>0),
 provider_team_id bigint NOT NULL CHECK(provider_team_id>0),
 revision integer NOT NULL CHECK(revision>0),
 request_id uuid NOT NULL UNIQUE,
 request jsonb NOT NULL,
 selection jsonb NOT NULL,
 writer text NOT NULL DEFAULT session_user,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tournament_id,provider_team_id,revision)
);
REVOKE ALL ON preparation_authority.account_five_selections FROM PUBLIC;
CREATE TRIGGER account_five_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
 ON preparation_authority.account_five_selections FOR EACH STATEMENT
 EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
