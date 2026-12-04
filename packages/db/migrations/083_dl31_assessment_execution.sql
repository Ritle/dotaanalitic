CREATE TABLE dl31_assessment_starts (
  run_id uuid PRIMARY KEY REFERENCES dl31_assessment_reservations(run_id),
  synthetic_only boolean NOT NULL,
  started_at timestamptz NOT NULL
);

CREATE TABLE dl31_assessment_results (
  run_id uuid PRIMARY KEY REFERENCES dl31_assessment_starts(run_id),
  report_text text NOT NULL CHECK (octet_length(report_text) BETWEEN 2 AND 33554432
    AND report_text IS JSON OBJECT WITH UNIQUE KEYS),
  result_sha256 text NOT NULL,
  saved_at timestamptz NOT NULL
);

CREATE FUNCTION guard_dl31_assessment_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  reservation dl31_assessment_reservations%ROWTYPE;
  start_row dl31_assessment_starts%ROWTYPE;
  observed timestamptz;
  report jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'dl31_execution_immutable'; END IF;
  SELECT q.* INTO reservation FROM dl31_assessment_reservations q
    JOIN dl31_registration_receipts r ON r.digest=q.registration_sha256 AND r.singleton
    JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    JOIN schema_migrations m ON m.filename='083_dl31_assessment_execution.sql'
      AND m.checksum=(p.evidence::jsonb#>>'{manifest,code,packages/db/migrations/083_dl31_assessment_execution.sql}')
    WHERE q.run_id=NEW.run_id AND q.xmin<>pg_current_xact_id()::xid FOR SHARE OF u;
  IF NOT FOUND THEN RAISE EXCEPTION 'dl31_execution_reservation_unavailable'; END IF;
  observed := conditional_real_registration_clock();
  IF observed < reservation.reserved_at THEN RAISE EXCEPTION 'dl31_execution_clock_invalid'; END IF;
  IF TG_TABLE_NAME='dl31_assessment_starts' THEN
    IF NEW.synthetic_only AND current_database() !~ '^codex_ingest_[a-f0-9]{12}$'
      THEN RAISE EXCEPTION 'dl31_fixture_database_required'; END IF;
    NEW.started_at := observed;
  ELSE
    SELECT * INTO start_row FROM dl31_assessment_starts
      WHERE run_id=NEW.run_id AND xmin<>pg_current_xact_id()::xid;
    IF NOT FOUND OR observed < start_row.started_at THEN RAISE EXCEPTION 'dl31_execution_start_unconfirmed'; END IF;
    report := NEW.report_text::jsonb;
    IF report->>'format' IS DISTINCT FROM 'conditional-future-evaluation-report-v1'
      OR report->'syntheticOnly' IS DISTINCT FROM to_jsonb(start_row.synthetic_only)
      OR report->'activationAllowed' IS DISTINCT FROM 'false'::jsonb
      OR report->'deployable' IS DISTINCT FROM 'false'::jsonb
      OR COALESCE(report->>'status','') NOT IN ('insufficient','negative',
        CASE WHEN start_row.synthetic_only THEN 'positive_synthetic_only' ELSE 'positive' END)
      THEN RAISE EXCEPTION 'dl31_execution_report_invalid'; END IF;
    NEW.result_sha256 := encode(sha256(convert_to(NEW.report_text,'UTF8')),'hex');
    NEW.saved_at := observed;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER dl31_assessment_start_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_assessment_starts
FOR EACH ROW EXECUTE FUNCTION guard_dl31_assessment_execution();
CREATE TRIGGER dl31_assessment_start_truncate BEFORE TRUNCATE ON dl31_assessment_starts
FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_assessment_execution();
CREATE TRIGGER dl31_assessment_result_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_assessment_results
FOR EACH ROW EXECUTE FUNCTION guard_dl31_assessment_execution();
CREATE TRIGGER dl31_assessment_result_truncate BEFORE TRUNCATE ON dl31_assessment_results
FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_assessment_execution();
