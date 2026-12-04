CREATE TABLE dl31_assessment_reservations (
  registration_sha256 text PRIMARY KEY REFERENCES dl31_registration_plans(digest),
  run_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
  bundle_sha256 text NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  candidate_sha256 text NOT NULL CHECK (candidate_sha256 ~ '^[0-9a-f]{64}$'),
  environment_sha256 text NOT NULL CHECK (environment_sha256 ~ '^[0-9a-f]{64}$'),
  checked_at timestamptz NOT NULL,
  reserved_at timestamptz NOT NULL
);

CREATE FUNCTION guard_dl31_assessment_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  approved jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'dl31_assessment_reservation_immutable'; END IF;
  SELECT p.evidence::jsonb->'manifest' INTO approved
    FROM dl31_registration_receipts r JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id
    WHERE r.singleton AND r.digest=NEW.registration_sha256 AND u.is_active AND u.account_role='owner'
    FOR SHARE OF u;
  IF NOT FOUND THEN RAISE EXCEPTION 'dl31_registered_owner_unavailable'; END IF;
  NEW.reserved_at := conditional_real_registration_clock();
  IF NEW.checked_at < timestamptz '2027-02-09 00:00Z' OR NEW.checked_at > NEW.reserved_at
    THEN RAISE EXCEPTION 'dl31_assessment_reservation_clock_mismatch'; END IF;
  IF NEW.candidate_sha256 IS DISTINCT FROM approved->>'candidateSha256'
    OR NEW.environment_sha256 IS DISTINCT FROM approved->>'environmentSha256'
    OR NOT EXISTS (SELECT FROM schema_migrations WHERE filename='082_dl31_assessment_reservation.sql'
      AND checksum=approved->'code'->>'packages/db/migrations/082_dl31_assessment_reservation.sql')
    THEN RAISE EXCEPTION 'dl31_assessment_reservation_manifest_mismatch'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER dl31_assessment_reservation_guard BEFORE INSERT OR UPDATE OR DELETE ON dl31_assessment_reservations
FOR EACH ROW EXECUTE FUNCTION guard_dl31_assessment_reservation();
CREATE TRIGGER dl31_assessment_reservation_truncate BEFORE TRUNCATE ON dl31_assessment_reservations
FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_assessment_reservation();
