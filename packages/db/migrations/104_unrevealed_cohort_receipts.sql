-- Operators can freeze the inventory for this transaction without UPDATE/DELETE grants.
CREATE FUNCTION public.lock_research_cohort_exposure() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $$ LOCK TABLE public.research_exposure_snapshots IN SHARE MODE $$;
REVOKE ALL ON FUNCTION public.lock_research_cohort_exposure() FROM PUBLIC;

CREATE TABLE research_cohort_receipts (
  cohort_key text PRIMARY KEY CHECK (cohort_key ~ '^[a-z0-9][a-z0-9-]{0,95}$'),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_sha256 text NOT NULL REFERENCES research_artifacts(sha256),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE research_cohort_claims (
  mode text NOT NULL CHECK (mode IN ('bo3','draft_lab_h2')),
  namespace text NOT NULL CHECK (namespace IN ('pandascore_meeting','opendota_series','map')),
  external_id bigint NOT NULL CHECK (external_id > 0),
  cohort_key text NOT NULL REFERENCES research_cohort_receipts(cohort_key),
  PRIMARY KEY (mode, namespace, external_id)
);

CREATE TRIGGER research_cohort_receipts_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON research_cohort_receipts
FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER research_cohort_claims_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON research_cohort_claims
FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
