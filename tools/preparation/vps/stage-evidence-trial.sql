\set ON_ERROR_STOP on
-- Rehearsal only. No permanent grants, new players or global provider links.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;
SET LOCAL lock_timeout='3s';
SELECT pg_advisory_xact_lock(42133721);
CREATE TEMP TABLE trial_scope ON COMMIT DROP AS
 SELECT :'target' AS db, convert_from(decode(:'bundle','base64'),'UTF8')::jsonb AS batch;
DO $$
DECLARE entry jsonb; p jsonb; digest text; n int:=0;
BEGIN
 IF current_user<>'postgres' OR current_database() !~ '^prep_trial_[a-f0-9]{16}$'
   OR (SELECT db FROM trial_scope) IS DISTINCT FROM current_database()
 THEN RAISE EXCEPTION 'wrong_database'; END IF;
 IF (SELECT jsonb_typeof(batch) FROM trial_scope) IS DISTINCT FROM 'array'
   OR (SELECT jsonb_array_length(batch) FROM trial_scope) NOT BETWEEN 1 AND 2
   OR (SELECT count(DISTINCT b->>'primary') FROM trial_scope, jsonb_array_elements(batch) b)
       IS DISTINCT FROM (SELECT jsonb_array_length(batch) FROM trial_scope)
 THEN RAISE EXCEPTION 'invalid_scope'; END IF;
 FOR entry IN SELECT jsonb_array_elements(batch) FROM trial_scope LOOP
  p:=(entry->>'body')::jsonb;
  digest:=encode(sha256(convert_to(entry->>'body','UTF8')),'hex');
  IF digest IS NULL OR digest IS DISTINCT FROM entry->>'digest' OR
     coalesce(entry->>'primary','') !~ '^[1-9][0-9]{0,9}$' OR
     p->>'externalAccountId' IS DISTINCT FROM entry->>'primary' OR
     p->>'status' IS DISTINCT FROM 'verified' OR p->>'provider' IS DISTINCT FROM 'opendota' OR
     p->>'source' IS DISTINCT FROM 'reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers' OR
     coalesce(p->>'evidenceRef','') !~ ('^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:'||(entry->>'primary')||'$') OR
     (p->>'fetchedAt')::timestamptz>now() OR (p->>'knownAt')::timestamptz>now() OR (p->>'eventAt')::timestamptz>now()
   THEN RAISE EXCEPTION 'invalid_evidence'; END IF;
  IF NOT EXISTS(SELECT 1 FROM players WHERE id::text=p->>'playerId' AND opendota_account_id::text=entry->>'primary')
    OR EXISTS(SELECT 1 FROM player_account_evidence WHERE (player_id::text=p->>'playerId'
      OR external_account_id=entry->>'primary') AND evidence_sha256<>digest)
    OR EXISTS(SELECT 1 FROM player_external_accounts WHERE player_id::text=p->>'playerId' OR external_account_id=entry->>'primary')
    OR EXISTS(SELECT 1 FROM provider_player_links WHERE player_id::text=p->>'playerId' OR account_id=entry->>'primary')
   THEN RAISE EXCEPTION 'identity_conflict'; END IF;
  INSERT INTO player_account_evidence(player_id,provider,external_account_id,link_status,event_at,known_at,fetched_at,evidence_ref,source,evidence_sha256)
    VALUES ((p->>'playerId')::bigint,'opendota',entry->>'primary','verified',(p->>'eventAt')::timestamptz,
      (p->>'knownAt')::timestamptz,(p->>'fetchedAt')::timestamptz,p->>'evidenceRef',p->>'source',digest)
    ON CONFLICT(evidence_sha256) DO NOTHING;
  IF FOUND THEN n:=n+1; END IF;
 END LOOP;
 RAISE NOTICE 'inserted %',n;
END $$;
COMMIT;
-- A new transaction records local presence without backdating historical availability.
INSERT INTO public.account_evidence_local_receipts(evidence_id)
 SELECT e.id FROM public.player_account_evidence e
 JOIN jsonb_array_elements(convert_from(decode(:'bundle','base64'),'UTF8')::jsonb) b
   ON e.evidence_sha256=b->>'digest'
 WHERE current_database()=:'target' AND current_database() ~ '^prep_trial_[a-f0-9]{16}$'
 ON CONFLICT DO NOTHING;
