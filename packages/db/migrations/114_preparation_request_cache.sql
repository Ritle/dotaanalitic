-- Transient operator responses. Never write these into worker evidence or decisions.
CREATE TABLE preparation_authority.request_cache (
  cache_key text PRIMARY KEY CHECK (cache_key ~ '^(page:([2-9]|[1-4][0-9]|50)|tournament:[1-9][0-9]{0,18})$'),
  fetched_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  body text NOT NULL CHECK (octet_length(body) BETWEEN 2 AND 2097152),
  digest text NOT NULL,
  CHECK (fetched_at<=recorded_at AND fetched_at>recorded_at-interval '5 minutes')
);
REVOKE ALL ON preparation_authority.request_cache FROM PUBLIC;

CREATE VIEW preparation_authority.current_requests WITH (security_barrier=true) AS
 SELECT cache_key,fetched_at,recorded_at,body,digest
 FROM preparation_authority.request_cache r
 WHERE recorded_at<=statement_timestamp() AND fetched_at>statement_timestamp()-interval '5 minutes'
   AND NOT EXISTS (
     SELECT 1 FROM preparation_authority.stage_scope s
     WHERE r.cache_key='tournament:'||s.stage AND s.attempted_at>r.fetched_at
   );
REVOKE ALL ON preparation_authority.current_requests FROM PUBLIC;

CREATE FUNCTION preparation_authority.cache_request(k text, payload text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  item jsonb;
  endpoint text;
  stamp text;
BEGIN
  IF octet_length(payload)>2097152 THEN RAISE EXCEPTION 'request_too_large'; END IF;
  item:=payload::jsonb;
  stamp:=item#>>'{source,fetchedAt}';
  endpoint:=CASE WHEN k LIKE 'page:%'
    THEN '/dota2/matches/upcoming?sort=scheduled_at,id&page='||split_part(k,':',2)||'&per_page=20'
    ELSE '/tournaments/'||split_part(k,':',2)||'/rosters' END;
  IF item#>>'{source,endpoint}' IS DISTINCT FROM endpoint
    OR item#>>'{source,provider}' IS DISTINCT FROM 'pandascore'
    OR jsonb_typeof(item->'data') IS DISTINCT FROM 'array'
    OR stamp IS NULL OR stamp !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
  THEN RAISE EXCEPTION 'invalid_request_source'; END IF;
  DELETE FROM preparation_authority.request_cache
    WHERE fetched_at<=statement_timestamp()-interval '5 minutes'
       OR (cache_key=k AND NOT EXISTS (
         SELECT 1 FROM preparation_authority.current_requests WHERE cache_key=k
       ));
  INSERT INTO preparation_authority.request_cache(cache_key,fetched_at,body,digest)
    VALUES(k,stamp::timestamptz,payload,encode(sha256(convert_to(payload,'UTF8')),'hex'));
END $$;
REVOKE ALL ON FUNCTION preparation_authority.cache_request(text,text) FROM PUBLIC;
