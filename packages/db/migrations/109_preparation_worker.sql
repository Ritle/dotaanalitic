-- Keep autonomous sources and retries separate from the PC1 operational projection.
CREATE TABLE preparation_authority.worker_stages (
  stage bigint PRIMARY KEY CHECK(stage>0),
  schedule_id bigint NOT NULL,
  watch_until timestamptz NOT NULL,
  next_at timestamptz NOT NULL DEFAULT '-infinity',
  attempted_at timestamptz,
  failure text
);
CREATE TABLE preparation_authority.worker_rosters (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stage bigint NOT NULL REFERENCES preparation_authority.worker_stages(stage),
  schedule_id bigint NOT NULL,
  origin text NOT NULL CHECK(origin IN ('shared','pandascore')),
  body text NOT NULL CHECK(octet_length(body) BETWEEN 2 AND 2097152),
  digest text NOT NULL CHECK(digest=encode(sha256(convert_to(body,'UTF8')),'hex')),
  fetched_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(fetched_at<=recorded_at AND fetched_at>recorded_at-interval '5 minutes'),
  UNIQUE(stage,fetched_at),
  UNIQUE(stage,id)
);
CREATE TRIGGER worker_rosters_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON preparation_authority.worker_rosters FOR EACH STATEMENT
  EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
CREATE TABLE preparation_authority.worker_results (
  stage bigint NOT NULL,
  receipt_id bigint NOT NULL,
  provider_team_id bigint NOT NULL CHECK(provider_team_id>0),
  status text NOT NULL CHECK(status IN ('ready','review','unavailable')),
  reasons text[] NOT NULL,
  decision_revision integer,
  general_revision integer,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(stage,provider_team_id),
  FOREIGN KEY(stage,receipt_id) REFERENCES preparation_authority.worker_rosters(stage,id),
  CHECK((status='ready')=(decision_revision IS NOT NULL))
);
-- A pending demand is not proof of a completed pro-history refresh.
CREATE TABLE preparation_authority.history_demand (
  stage bigint NOT NULL,
  provider_team_id bigint NOT NULL,
  accounts jsonb NOT NULL CHECK(jsonb_array_length(accounts)=5),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(stage,provider_team_id),
  FOREIGN KEY(stage,provider_team_id) REFERENCES preparation_authority.worker_results(stage,provider_team_id)
);
REVOKE ALL ON preparation_authority.worker_stages,preparation_authority.worker_rosters,
 preparation_authority.worker_results,preparation_authority.history_demand FROM PUBLIC;

-- SELECT FOR SHARE requires UPDATE privilege. Do not grant the service UPDATE on app_users.
CREATE FUNCTION preparation_authority.lock_active_owner(actor uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM public.app_users WHERE id=actor AND is_active AND account_role='owner' FOR SHARE)
$$;
REVOKE ALL ON FUNCTION preparation_authority.lock_active_owner(uuid) FROM PUBLIC;
