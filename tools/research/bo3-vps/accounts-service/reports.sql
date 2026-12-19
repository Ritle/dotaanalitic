CREATE TABLE IF NOT EXISTS bo3_watch.account_reports (
  page_id bigint PRIMARY KEY REFERENCES bo3_watch.cycles(page_id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  input_sha text NOT NULL CHECK(input_sha ~ '^[0-9a-f]{64}$'),
  release_sha text NOT NULL CHECK(release_sha ~ '^[0-9a-f]{64}$'),
  data_page bigint NOT NULL REFERENCES bo3_watch.account_reports(page_id),
  body text,
  digest text CHECK(digest IS NOT DISTINCT FROM encode(sha256(convert_to(body,'UTF8')),'hex')),
  CHECK ((page_id=data_page AND body IS NOT NULL AND octet_length(body)<=2097152
     AND (body::jsonb->>'page')::bigint=page_id AND jsonb_typeof(body::jsonb->'teams')='array')
    OR (data_page<page_id AND body IS NULL))
);
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid='bo3_watch.account_reports'::regclass AND tgname='immutable') THEN
    CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bo3_watch.account_reports
      FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
  END IF;
END $$;
