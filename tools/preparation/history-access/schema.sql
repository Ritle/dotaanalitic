-- Registry extension, after 075/076/104. No default policy: an absent head holds all maps.
CREATE TABLE history_access_policy_head (
 singleton boolean PRIMARY KEY CHECK(singleton),
 artifact_sha256 text NOT NULL REFERENCES research_artifacts(sha256),
 selected_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE history_access_admissions (
 request_sha256 text PRIMARY KEY CHECK(request_sha256 ~ '^[a-f0-9]{64}$'),
 exposure_sha256 text NOT NULL REFERENCES research_exposure_snapshots(sha256),
 policy_sha256 text NOT NULL REFERENCES research_artifacts(sha256),
 metadata_sha256 text NOT NULL REFERENCES research_artifacts(sha256),
 claims_sha256 text NOT NULL CHECK(claims_sha256 ~ '^[a-f0-9]{64}$'),
 registry_sha256 text NOT NULL CHECK(registry_sha256 ~ '^[a-f0-9]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER history_access_admissions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON history_access_admissions
 FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE FUNCTION lock_history_access_registry() RETURNS void
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 LOCK TABLE public.research_exposure_snapshots IN SHARE ROW EXCLUSIVE MODE;
 LOCK TABLE public.research_cohort_receipts,public.research_cohort_claims,public.history_access_policy_head IN SHARE MODE;
$$;
REVOKE ALL ON FUNCTION lock_history_access_registry() FROM PUBLIC;
REVOKE ALL ON history_access_policy_head,history_access_admissions FROM PUBLIC;
