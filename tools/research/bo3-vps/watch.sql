-- Run independently from Node, including after ExecStartPre fails.
WITH current_state AS (
  SELECT (SELECT max(fetched_at) FROM schedule_feed.pages) AS fetched,
    (SELECT max(completed_at) FROM bo3_watch.cycles) AS completed,
    (SELECT slots FROM bo3_watch.cycles ORDER BY page_id DESC LIMIT 1) AS slots
), issues AS (
  SELECT coalesce(jsonb_agg(s->>'id' ORDER BY s->>'id'),'[]') AS meetings FROM current_state,
    LATERAL jsonb_array_elements(slots) s
  WHERE s->>'status' NOT IN ('saved','already_saved','registered_study')
    AND (s->>'status'='changed_opponents' OR (s->>'deadline')::timestamptz<=now()+interval '30 minutes')
), status AS (
  SELECT CASE WHEN current_setting('bo3_watch.runtime',true) IN ('timer_disabled','collector_failed')
      THEN current_setting('bo3_watch.runtime')
    WHEN fetched IS NULL OR fetched<=now()-interval '5 minutes' THEN 'stale_schedule'
    WHEN completed IS NULL OR completed<=now()-interval '5 minutes' THEN 'collector_stalled'
    WHEN meetings<>'[]'::jsonb THEN 'forecast_at_risk' ELSE 'ok' END AS code, meetings
  FROM current_state CROSS JOIN issues
), changed AS (
  INSERT INTO bo3_watch.alerts(code,meetings)
    SELECT code,meetings FROM status WHERE (code,meetings) IS DISTINCT FROM
      (SELECT ROW(code,meetings) FROM bo3_watch.alerts ORDER BY recorded_at DESC LIMIT 1)
    RETURNING code,meetings
)
SELECT code,meetings,pg_notify('bo3_watch_status',code) FROM changed;
