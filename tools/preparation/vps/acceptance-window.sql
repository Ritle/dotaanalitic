-- Historical evidence for [from, until). Power state must be established separately.
-- Use a read-only transaction. Both bounds are mandatory, with explicit UTC offsets.
WITH params AS (
  SELECT current_setting('preparation.window_from') AS a,
         current_setting('preparation.window_until') AS b
), bounds AS (
  SELECT a::timestamptz AS lo,b::timestamptz AS hi
  FROM params
  WHERE a ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
    AND b ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
    AND a::timestamptz<b::timestamptz AND b::timestamptz<=statement_timestamp()
), receipts AS (
  SELECT r.id,r.stage,r.recorded_at,r.fetched_at,r.digest,r.origin,t.hi,
         r.body::jsonb->'data' AS teams,r.body::jsonb#>>'{source,payloadSha256}' AS payload_sha
  FROM preparation_authority.worker_rosters r CROSS JOIN bounds t
  WHERE r.fetched_at>=t.lo AND r.recorded_at<t.hi
    AND r.fetched_at<=r.recorded_at AND r.digest=encode(sha256(convert_to(r.body,'UTF8')),'hex')
    AND r.body::jsonb#>>'{source,provider}'='pandascore'
    AND r.body::jsonb#>>'{source,endpoint}'='/tournaments/'||r.stage||'/rosters'
    AND (r.body::jsonb#>>'{source,fetchedAt}')::timestamptz=r.fetched_at
), saved AS (
  -- A worker save has permanent evidence even after another pass replaces worker_results.
  SELECT DISTINCT d.owner_id,d.tournament_id,d.provider_team_id,d.revision
  FROM receipts r
  JOIN preparation_authority.decisions d ON d.tournament_id=r.stage AND d.origin='automatic'
    AND d.recorded_at>=r.recorded_at AND d.recorded_at<r.hi
    AND (d.selection#>>'{source,fetchedAt}')::timestamptz=r.fetched_at
    AND d.selection#>>'{source,rosterSha256}'=r.payload_sha
  JOIN preparation_authority.requests q USING(owner_id,tournament_id,provider_team_id,revision)
  JOIN preparation_authority.validation_receipts v ON v.owner_id=q.owner_id AND v.request_id=q.request_id
  WHERE q.outcome='saved' AND q.recorded_at>=d.recorded_at AND v.recorded_at>=q.recorded_at AND v.recorded_at<r.hi
    AND v.evidence_sha256=encode(sha256(convert_to(v.evidence_text,'UTF8')),'hex')
    AND v.evidence_text::jsonb#>>'{proofs,roster,observationId}'='worker:'||r.id
    AND v.evidence_text::jsonb#>>'{proofs,roster,snapshotSha256}'=r.digest
    AND v.evidence_text::jsonb#>>'{scope,providerTeamId}'=d.provider_team_id::text
    AND v.evidence_text::jsonb#>>'{scope,tournamentId}'=r.stage::text
    AND r.teams @> jsonb_build_array(jsonb_build_object('providerTeamId',d.provider_team_id::text))
), retained AS (
  -- Only surviving last checks can prove reuse. Do not extrapolate to older cycles.
  SELECT w.status,EXISTS(
    SELECT FROM preparation_authority.decisions d
    WHERE d.tournament_id=w.stage AND d.provider_team_id=w.provider_team_id
      AND d.revision=w.decision_revision AND d.origin='automatic' AND d.recorded_at<r.fetched_at
      AND d.owner_id=(SELECT id FROM public.app_users WHERE is_active AND account_role='owner')
  ) AS reused
  FROM receipts r JOIN preparation_authority.worker_results w ON w.stage=r.stage AND w.receipt_id=r.id
  WHERE w.checked_at>=r.recorded_at AND w.checked_at<r.hi
)
SELECT CASE WHEN NOT EXISTS(SELECT FROM bounds) THEN jsonb_build_object('status','invalid_window')
 ELSE jsonb_build_object('format','preparation-window-v1','from',a,'until',b,'checkedAt',statement_timestamp(),
   'powerState','not_verified','directReceipts',(SELECT count(*) FROM receipts WHERE origin='pandascore'),
   'sharedReceipts',(SELECT count(*) FROM receipts WHERE origin='shared'),
   'emptyReceipts',(SELECT count(*) FROM receipts WHERE teams='[]'::jsonb),
   'stages',(SELECT count(DISTINCT stage) FROM receipts),
   'firstDecisions',(SELECT count(*) FROM saved WHERE revision=1),
   'revisions',(SELECT count(*) FROM saved WHERE revision>1),
   'retainedChecks',(SELECT count(*) FROM retained),
   'retainedRechecks',(SELECT count(*) FROM retained WHERE status='ready' AND reused),
   'retainedReview',(SELECT count(*) FROM retained WHERE status='review'),
   'retainedUnavailable',(SELECT count(*) FROM retained WHERE status='unavailable'))
 END AS report FROM params;
