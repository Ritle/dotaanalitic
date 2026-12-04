-- One durable first response for the league bound by the approved DL31 receipt.
CREATE TABLE dl31_first_requests (
  registration_sha256 text PRIMARY KEY REFERENCES dl31_registration_plans(digest),
  operation_id uuid NOT NULL UNIQUE,
  endpoint text NOT NULL CHECK (endpoint ~ '^/leagues/[1-9][0-9]{0,18}/matches$'),
  reserved_at timestamptz NOT NULL,
  writer_xid xid8 NOT NULL
);

CREATE TABLE dl31_first_responses (
  operation_id uuid PRIMARY KEY REFERENCES dl31_first_requests(operation_id),
  observed_at timestamptz NOT NULL,
  http_status integer CHECK (http_status BETWEEN 200 AND 599),
  result_code text CHECK (result_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  body bytea CHECK (octet_length(body) <= 8388608),
  body_sha256 text GENERATED ALWAYS AS (encode(sha256(body), 'hex')) STORED,
  CHECK (body IS NOT NULL OR result_code IS NOT NULL),
  CHECK (body IS NULL OR (http_status BETWEEN 200 AND 299 AND http_status IS NOT NULL))
);

CREATE FUNCTION dl31_first_request_in_window(request_id uuid) RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT coalesce((SELECT q.writer_xid <> pg_current_xact_id()
    AND q.reserved_at <= t.at AND t.at < q.reserved_at + interval '30 seconds'
    AND t.at < timestamptz '2027-02-02 00:00Z' AND u.is_active AND u.account_role='owner'
    AND NOT EXISTS (SELECT FROM dl31_first_responses r WHERE r.operation_id=q.operation_id)
    FROM dl31_first_requests q JOIN dl31_registration_plans p ON p.digest=q.registration_sha256
    JOIN app_users u ON u.id=p.owner_id
    CROSS JOIN (SELECT conditional_real_registration_clock() AS at) t
    WHERE q.operation_id=request_id), false);
$$;

CREATE FUNCTION guard_dl31_first_collection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  confirmed record;
  reservation dl31_first_requests%ROWTYPE;
  observed timestamptz;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'dl31_collection_immutable'; END IF;
  IF TG_TABLE_NAME='dl31_first_requests' THEN
    SELECT r.observed_at, r.xmin AS receipt_xid,
      (p.evidence::jsonb->>'firstScheduledAt')::timestamptz AS first_start,
      p.evidence::jsonb->>'openDotaLeagueId' AS league_id INTO confirmed
    FROM dl31_registration_receipts r JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    WHERE r.singleton AND r.digest=NEW.registration_sha256 FOR SHARE OF u;
    IF NOT FOUND OR confirmed.receipt_xid=pg_current_xact_id()::xid
      OR NEW.endpoint IS DISTINCT FROM '/leagues/' || confirmed.league_id || '/matches'
    THEN RAISE EXCEPTION 'dl31_collection_receipt_required'; END IF;
    observed := conditional_real_registration_clock();
    IF (observed >= confirmed.first_start AND observed >= confirmed.observed_at
      AND observed < timestamptz '2027-02-02 00:00Z') IS DISTINCT FROM true
    THEN RAISE EXCEPTION 'dl31_collection_window_closed'; END IF;
    NEW.reserved_at := observed;
    NEW.writer_xid := pg_current_xact_id();
  ELSE
    SELECT * INTO STRICT reservation FROM dl31_first_requests WHERE operation_id=NEW.operation_id;
    IF reservation.writer_xid=pg_current_xact_id() THEN RAISE EXCEPTION 'dl31_collection_reservation_uncommitted'; END IF;
    NEW.observed_at := conditional_real_registration_clock();
    IF NEW.observed_at < reservation.reserved_at THEN RAISE EXCEPTION 'dl31_collection_clock_regression'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dl31_first_request_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_first_requests
  FOR EACH ROW EXECUTE FUNCTION guard_dl31_first_collection();
CREATE TRIGGER dl31_first_response_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_first_responses
  FOR EACH ROW EXECUTE FUNCTION guard_dl31_first_collection();
CREATE TRIGGER dl31_first_request_no_truncate BEFORE TRUNCATE ON dl31_first_requests
  FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_first_collection();
CREATE TRIGGER dl31_first_response_no_truncate BEFORE TRUNCATE ON dl31_first_responses
  FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_first_collection();
