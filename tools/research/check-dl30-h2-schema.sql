-- Run against the application database as the intended audit reader.
BEGIN READ ONLY;
WITH required(table_name, column_name) AS (VALUES
  ('matches', 'id'), ('matches', 'series_id'), ('matches', 'map_number'),
  ('matches', 'is_pro'), ('matches', 'started_at'), ('matches', 'duration_seconds'),
  ('matches', 'radiant_team_id'), ('matches', 'dire_team_id'), ('matches', 'radiant_win'),
  ('matches', 'league_id'), ('series', 'id'), ('series', 'provider'),
  ('series', 'provider_series_id'), ('leagues', 'id'), ('leagues', 'opendota_league_id'),
  ('teams', 'id'), ('teams', 'opendota_team_id'), ('match_players', 'match_id'),
  ('match_players', 'player_slot'), ('match_players', 'source_account_id'),
  ('provider_ingest_receipts', 'id'), ('provider_ingest_receipts', 'canonical_match_id'),
  ('provider_ingest_receipts', 'provider'), ('provider_ingest_receipts', 'provider_match_id'),
  ('provider_ingest_receipts', 'payload_sha256'), ('provider_ingest_receipts', 'adapter_version'),
  ('provider_ingest_receipts', 'fetched_at'), ('provider_ingest_receipts', 'source_payload'),
  ('provider_ingest_receipts', 'status'), ('app_users', 'id'),
  ('app_users', 'account_role'), ('app_users', 'is_active'),
  ('journal_provider_result_receipts', 'id'), ('journal_provider_result_receipts', 'provider_match_id'),
  ('journal_provider_result_receipts', 'observation_text'), ('journal_provider_result_receipts', 'observation_sha256')
), columns_checked AS (
  SELECT r.*, c.oid AS table_oid, a.attname IS NOT NULL AS present
  FROM required r
  LEFT JOIN pg_namespace n ON n.nspname = 'public'
  LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = r.table_name
  LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = r.column_name
    AND a.attnum > 0 AND NOT a.attisdropped
), tables_checked AS (
  SELECT DISTINCT table_name, table_oid FROM columns_checked
)
SELECT jsonb_build_object(
  'format', 'dl30-h2-database-schema-check-v1',
  'checkedAt', statement_timestamp(),
  'database', current_database(),
  'role', current_user,
  'requiredColumns', (SELECT count(*) FROM required),
  'missingColumns', (SELECT coalesce(jsonb_agg(table_name || '.' || column_name ORDER BY table_name, column_name)
    FILTER (WHERE NOT present), '[]'::jsonb) FROM columns_checked),
  'missingSelect', (SELECT coalesce(jsonb_agg(table_name ORDER BY table_name)
    FILTER (WHERE table_oid IS NULL OR NOT has_table_privilege(table_oid, 'SELECT')), '[]'::jsonb) FROM tables_checked),
  'outcomeFunctionPresent', to_regprocedure('public.verify_training_outcome(bigint,timestamptz,text)') IS NOT NULL
);
COMMIT;
