-- One independently approved H2 protocol for the DreamLeague 31 main event.
CREATE TABLE dl31_registration_plans (
  digest text PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_users(id),
  evidence text NOT NULL CHECK (evidence IS JSON OBJECT WITH UNIQUE KEYS),
  inventory_text text NOT NULL CHECK (inventory_text IS JSON OBJECT WITH UNIQUE KEYS),
  recorded_at timestamptz NOT NULL,
  writer_xid xid8 NOT NULL,
  CHECK (digest = encode(sha256(convert_to(evidence,'UTF8')),'hex')),
  CHECK (octet_length(inventory_text) <= 33554432)
);
CREATE TABLE dl31_registration_receipts (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  digest text NOT NULL REFERENCES dl31_registration_plans(digest),
  observed_at timestamptz NOT NULL
);

CREATE FUNCTION guard_dl31_registration() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  plan dl31_registration_plans%ROWTYPE;
  p jsonb;
  ids jsonb;
  meetings jsonb;
  parity jsonb;
  od_keys jsonb;
  at_time timestamptz;
  first_start timestamptz;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'dl31_registration_immutable'; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'read_committed_required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dl31_registration',0));
  IF EXISTS (SELECT FROM dl31_registration_receipts) THEN RAISE EXCEPTION 'dl31_receipt_exists'; END IF;
  IF TG_TABLE_NAME = 'dl31_registration_plans' THEN
    plan := NEW;
  ELSE
    SELECT * INTO STRICT plan FROM dl31_registration_plans WHERE digest=NEW.digest;
    IF plan.writer_xid=pg_current_xact_id() THEN RAISE EXCEPTION 'dl31_commit_unobserved'; END IF;
  END IF;
  PERFORM id FROM app_users WHERE id=plan.owner_id AND is_active AND account_role='owner' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'dl31_active_owner_required'; END IF;
  p := plan.evidence::jsonb;
  ids := plan.inventory_text::jsonb;
  IF p->>'format' IS DISTINCT FROM 'dl31-owner-review-v2'
    OR p#>>'{manifest,candidateSha256}' IS DISTINCT FROM '9eb1e2c0c7736aab9afefdf15972d539f22173ba9569d01620712371a635167b'
    OR p#>>'{manifest,policySha256}' IS DISTINCT FROM '77fa352544f4938e8b1cd69a2772894cff6b34df4b954e97677d36ea10ce388f'
    OR p#>>'{manifest,proposalSha256}' IS DISTINCT FROM '2c8396b88d30d00b3f60d75d8c870e372aa2428502d0f87bfee02ca2eb767ec4'
    OR NOT EXISTS (SELECT FROM schema_migrations WHERE filename='079_dl31_registration.sql'
      AND checksum=p->'manifest'->'code'->>'packages/db/migrations/079_dl31_registration.sql')
    OR NOT (p#>'{manifest,code}' ?& ARRAY['tools/research/conditional_future_evaluate.py','tools/research/conditional-evaluator.mjs',
      'tools/research/conditional-evaluation.mjs','tools/research/conditional-enrollment.mjs','tools/research/conditional-future-source-binding.mjs',
      'tools/research/conditional-future-holdout.mts','tools/research/player-hero-inference.mts','pnpm-lock.yaml',
      'tools/research/check-dl31-catalogs.mjs','tools/research/review-dl31-schedule.mjs','tools/research/verify-dl31-report.mjs',
      'tools/research/prepare-dl31-registration.mjs','tools/research/register-dl31.mjs','tools/research/check-dl30-swiss-environment.mjs'])
    OR EXISTS (SELECT FROM jsonb_each_text(p#>'{manifest,code}') c WHERE coalesce(c.value,'') !~ '^[a-f0-9]{64}$')
    OR EXISTS (SELECT FROM unnest(ARRAY['privateSha','paritySha256','environmentSha256']) k
      WHERE coalesce(p->'manifest'->>k,'') !~ '^[a-f0-9]{64}$')
    OR coalesce(p->>'scheduleSha256','') !~ '^[a-f0-9]{64}$'
    OR coalesce(p->>'openDotaLeagueId','') !~ '^[1-9][0-9]*$'
    OR coalesce(p->>'pandaScoreEditionId','') !~ '^[1-9][0-9]*$'
    OR p->>'exclusionUnionSha256' IS DISTINCT FROM encode(sha256(convert_to(plan.inventory_text,'UTF8')),'hex')
  THEN RAISE EXCEPTION 'dl31_package_changed'; END IF;
  parity := (p#>>'{manifest,parityText}')::jsonb;
  IF p#>>'{manifest,paritySha256}' IS DISTINCT FROM encode(sha256(convert_to(p#>>'{manifest,parityText}','UTF8')),'hex')
    OR parity->>'candidateSha256' IS DISTINCT FROM p#>>'{manifest,candidateSha256}'
    OR parity->>'environmentSha256' IS DISTINCT FROM p#>>'{manifest,environmentSha256}'
    OR parity->>'runtimeSha256' IS DISTINCT FROM '050f1c04a260d2932cbffbe562620924d70e755fe18f3ff3b990d64f67767522'
    OR parity#>>'{typescriptParity,status}' IS DISTINCT FROM 'PASS'
    OR parity#>>'{typescriptParity,comparisons}' IS DISTINCT FROM '1570'
    OR parity#>>'{pythonParity,comparisons}' IS DISTINCT FROM '1570'
    OR parity#>>'{pythonParity,vectors}' IS DISTINCT FROM '262'
    OR parity->'evaluationPerformedOnTargetMaps' IS DISTINCT FROM 'false'::jsonb
  THEN RAISE EXCEPTION 'dl31_parity_unverified'; END IF;
  IF jsonb_typeof(p->'registryRevisions') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'registryRevisions')=0
    OR EXISTS (SELECT FROM jsonb_array_elements_text(p->'registryRevisions') r WHERE coalesce(r,'') !~ '^[a-f0-9]{64}$')
    OR jsonb_typeof(p->'slots') IS DISTINCT FROM 'array'
    OR jsonb_array_length(p->'slots') < 25
    OR jsonb_array_length(p->'slots') IS DISTINCT FROM (p->>'plannedSeries')::integer
    OR coalesce((p#>>'{plannedMaps,max}')::integer,0) < 50
    OR EXISTS (SELECT FROM jsonb_array_elements(p->'slots') s WHERE coalesce(s->>'matchId','') !~ '^[1-9][0-9]*$'
      OR coalesce(trim(s->>'slot'),'')='' OR jsonb_typeof(s->'teamsPending') IS DISTINCT FROM 'boolean')
    OR (SELECT count(DISTINCT s->>'matchId') FROM jsonb_array_elements(p->'slots') s) <> jsonb_array_length(p->'slots')
    OR (SELECT count(DISTINCT s->>'slot') FROM jsonb_array_elements(p->'slots') s) <> jsonb_array_length(p->'slots')
  THEN RAISE EXCEPTION 'dl31_scope_unverified'; END IF;

  LOCK TABLE matches,series,provider_ingest_receipts,journal_provider_result_receipts IN SHARE MODE;
  meetings := ids->'pandaScoreMeetingIds';
  IF EXISTS (SELECT FROM unnest(ARRAY['mapIds','openDotaSeriesIds','pandaScoreMeetingIds']) k
    WHERE jsonb_typeof(ids->k) IS DISTINCT FROM 'array' OR jsonb_array_length(ids->k)>100000
      OR EXISTS (SELECT FROM jsonb_array_elements(ids->k) v WHERE jsonb_typeof(v) <> 'string'
        OR (v #>> '{}') !~ '^[1-9][0-9]{0,18}$' OR (v #>> '{}')::numeric > 9223372036854775807)
      OR (SELECT count(DISTINCT v) FROM jsonb_array_elements_text(ids->k) v) <> jsonb_array_length(ids->k))
  THEN RAISE EXCEPTION 'dl31_inventory_invalid'; END IF;
  SELECT coalesce(jsonb_agg(format('["opendota","%s"]',id)),'[]') INTO od_keys
    FROM jsonb_array_elements_text(ids->'openDotaSeriesIds') id;
  IF NOT dl30_inventory_current(jsonb_build_object('mapIds',ids->'mapIds','canonicalSeriesKeys',od_keys))
    OR EXISTS (SELECT provider_match_id::text FROM journal_provider_result_receipts
      WHERE observation_text::jsonb #>> '{source,provider}'='pandascore'
      EXCEPT SELECT value FROM jsonb_array_elements_text(meetings))
  THEN RAISE EXCEPTION 'dl31_inventory_changed'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p->'slots') s WHERE meetings ? (s->>'matchId'))
    OR EXISTS (SELECT FROM matches WHERE league_id::text=p->>'openDotaLeagueId')
    OR EXISTS (SELECT FROM provider_ingest_receipts WHERE provider='opendota' AND source_payload->>'leagueid'=p->>'openDotaLeagueId')
  THEN RAISE EXCEPTION 'dl31_target_already_observed'; END IF;
  at_time := conditional_real_registration_clock();
  first_start := (p->>'firstScheduledAt')::timestamptz;
  IF first_start IS NULL OR first_start < timestamptz '2027-01-19 00:00Z' OR first_start >= timestamptz '2027-02-02 00:00Z'
    OR at_time >= first_start OR NOT coalesce(isfinite((p->>'scheduleCheckedAt')::timestamptz),false)
    OR (p->>'scheduleCheckedAt')::timestamptz > at_time
    OR EXISTS (SELECT FROM unnest(ARRAY['local','peer']) k
      WHERE coalesce(p->'pcReviews'->k->>'sha256','') !~ '^[a-f0-9]{64}$'
        OR NOT coalesce(isfinite((p->'pcReviews'->k->>'capturedAt')::timestamptz),false)
        OR (p->'pcReviews'->k->>'capturedAt')::timestamptz > at_time)
    OR p#>>'{pcReviews,local,sha256}' = p#>>'{pcReviews,peer,sha256}'
  THEN RAISE EXCEPTION 'dl31_registration_time_or_review_invalid'; END IF;
  IF TG_TABLE_NAME = 'dl31_registration_plans' THEN
    NEW.recorded_at := at_time;
    NEW.writer_xid := pg_current_xact_id();
  ELSE
    IF at_time < plan.recorded_at THEN RAISE EXCEPTION 'dl31_clock_regression'; END IF;
    NEW.observed_at := at_time;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dl31_plan_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_registration_plans
FOR EACH ROW EXECUTE FUNCTION guard_dl31_registration();
CREATE TRIGGER dl31_receipt_write BEFORE INSERT OR UPDATE OR DELETE ON dl31_registration_receipts
FOR EACH ROW EXECUTE FUNCTION guard_dl31_registration();
CREATE TRIGGER dl31_plan_truncate BEFORE TRUNCATE ON dl31_registration_plans
FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_registration();
CREATE TRIGGER dl31_receipt_truncate BEFORE TRUNCATE ON dl31_registration_receipts
FOR EACH STATEMENT EXECUTE FUNCTION guard_dl31_registration();
