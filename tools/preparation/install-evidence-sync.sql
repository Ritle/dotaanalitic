-- psql as administrator on the operational copy. No new login or direct table grants.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dota_operations_loader;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_namespace n,LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) g WHERE n.nspname='public' AND g.privilege_type='CREATE' AND g.grantee NOT IN (n.nspowner,'dota_operations_loader'::regrole)) THEN RAISE EXCEPTION 'unsafe schema permissions'; END IF;
 IF current_database() <> 'dota_operations_stage' THEN RAISE EXCEPTION 'wrong operational database'; END IF;
END $$;

CREATE OR REPLACE FUNCTION operations_sync.missing_roster_evidence(keys text[])
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT DISTINCT k FROM unnest(keys) k WHERE NOT EXISTS (
   SELECT 1 FROM public.player_account_evidence p JOIN public.account_evidence_local_receipts r ON r.evidence_id=p.id
   WHERE p.evidence_sha256=k AND r.database_key=public.account_evidence_database_key())
$$;

CREATE OR REPLACE FUNCTION operations_sync.receive_roster_evidence(batch jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE entry jsonb; proof jsonb; body text; digest text;
BEGIN
 IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch)>256 THEN RAISE EXCEPTION 'invalid evidence batch'; END IF;
 FOR entry IN SELECT value FROM jsonb_array_elements(batch) LOOP
   body:=entry->>'body'; digest:=encode(sha256(convert_to(body,'UTF8')),'hex'); proof:=body::jsonb;
   IF digest IS DISTINCT FROM entry->>'digest' THEN RAISE EXCEPTION 'invalid proof digest'; END IF;
   IF NOT EXISTS(
     SELECT 1 FROM public.players WHERE id=(proof->>'playerId')::bigint AND opendota_account_id=(entry->>'primary')::bigint
   ) THEN RAISE EXCEPTION 'unmatched numeric player' USING ERRCODE='P1001'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.provider_player_links WHERE player_id=(proof->>'playerId')::bigint)
      AND NOT EXISTS(SELECT 1 FROM public.expected_roster_catalogue_bindings WHERE binding->'players' @> jsonb_build_array(jsonb_build_object('playerId',proof->>'playerId')))
      AND NOT EXISTS(SELECT 1 FROM public.owner_lineup_templates WHERE lineup @> jsonb_build_array(jsonb_build_object('playerId',proof->>'playerId')))
   THEN RAISE EXCEPTION 'roster records not synchronized' USING ERRCODE='P1001'; END IF;
   INSERT INTO public.player_account_evidence(player_id,provider,external_account_id,link_status,event_at,known_at,fetched_at,evidence_ref,source,evidence_sha256)
   VALUES ((proof->>'playerId')::bigint,proof->>'provider',proof->>'externalAccountId',proof->>'status',
     (proof->>'eventAt')::timestamptz,(proof->>'knownAt')::timestamptz,(proof->>'fetchedAt')::timestamptz,proof->>'evidenceRef',proof->>'source',digest)
   ON CONFLICT(evidence_sha256) DO NOTHING;
 END LOOP;
END $$;

-- A separate capability for PC1. Never create a player, provider link,
-- participation claim or role from a catalogue entry.
CREATE OR REPLACE FUNCTION operations_sync.receive_catalogue_evidence(batch jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE entry jsonb; p jsonb; account text; digest text; player bigint;
BEGIN
 IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch) NOT BETWEEN 1 AND 256
 THEN RAISE EXCEPTION 'invalid catalogue batch'; END IF;
 FOR entry IN SELECT value FROM jsonb_array_elements(batch) LOOP
   p:=(entry->>'body')::jsonb;
   account:=entry->>'primary';
   digest:=encode(sha256(convert_to(entry->>'body','UTF8')),'hex');
   IF digest IS NULL OR digest IS DISTINCT FROM entry->>'digest'
     OR coalesce(account,'') !~ '^[1-9][0-9]{0,9}$'
     OR p->>'externalAccountId' IS DISTINCT FROM account OR entry->>'account' IS DISTINCT FROM account
     OR coalesce(p->>'playerId','') !~ '^[1-9][0-9]{0,18}$'
     OR p->>'provider' IS DISTINCT FROM 'opendota'
     OR coalesce(p->>'status','') NOT IN ('verified','rejected')
     OR nullif(btrim(p->>'evidenceRef'),'') IS NULL
     OR NOT coalesce((p->>'fetchedAt')::timestamptz<=now(),false)
     OR NOT isfinite((p->>'fetchedAt')::timestamptz)
   THEN RAISE EXCEPTION 'invalid catalogue evidence'; END IF;
   player:=(p->>'playerId')::bigint;
   IF p->>'status'='verified' AND (
     NOT (coalesce(p->>'source','') IN (
       'reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers',
       'reviewed-current-catalogue-v1:https://api.opendota.com/api/proPlayers',
       'reviewed-current-profile-v1:https://api.opendota.com/api/players/'||account)
       OR coalesce(p->>'source','') ~ '^reviewed-single-account-v1:https://web[.]archive[.]org/web/[0-9]{14}id_/https://api[.]opendota[.]com/api/proPlayers[?]?$')
     OR p->>'evidenceRef' !~ ('^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:'||account||'$')
   ) THEN RAISE EXCEPTION 'unreviewed catalogue evidence'; END IF;
   PERFORM 1 FROM public.players WHERE id=player AND opendota_account_id::text=account FOR UPDATE;
   IF NOT FOUND OR EXISTS (SELECT 1 FROM public.player_external_accounts
     WHERE player_id=player OR external_account_id=account)
     OR EXISTS (SELECT 1 FROM public.player_account_evidence
       WHERE external_account_id=account AND player_id<>player)
     OR EXISTS (SELECT 1 FROM public.provider_player_links
       WHERE (account_id=account AND player_id<>player) OR (player_id=player AND account_id<>account))
     OR (p->>'status'='rejected' AND NOT EXISTS (SELECT 1 FROM public.player_account_evidence
       WHERE player_id=player AND external_account_id=account AND link_status='verified'))
   THEN RAISE EXCEPTION 'catalogue identity unavailable' USING ERRCODE='P1001'; END IF;
   INSERT INTO public.player_account_evidence(player_id,provider,external_account_id,link_status,event_at,known_at,fetched_at,evidence_ref,source,evidence_sha256)
   VALUES (player,'opendota',account,p->>'status',(p->>'eventAt')::timestamptz,
     (p->>'knownAt')::timestamptz,(p->>'fetchedAt')::timestamptz,p->>'evidenceRef',p->>'source',digest)
   ON CONFLICT(evidence_sha256) DO NOTHING;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION operations_sync.receive_catalogue_evidence(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operations_sync.receive_catalogue_evidence(jsonb) TO dota_registry_pc1;

CREATE OR REPLACE FUNCTION operations_sync.observe_roster_evidence(keys text[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF cardinality(keys)>256 OR EXISTS(SELECT k FROM unnest(keys) k WHERE NOT EXISTS (
   SELECT 1 FROM public.player_account_evidence WHERE evidence_sha256=k))
 THEN RAISE EXCEPTION 'unknown evidence'; END IF;
 INSERT INTO public.account_evidence_local_receipts(evidence_id)
 SELECT id FROM public.player_account_evidence WHERE evidence_sha256=ANY(keys) ON CONFLICT DO NOTHING;
END $$;

REVOKE ALL ON FUNCTION operations_sync.missing_roster_evidence(text[]),operations_sync.receive_roster_evidence(jsonb),
 operations_sync.observe_roster_evidence(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operations_sync.missing_roster_evidence(text[]),operations_sync.receive_roster_evidence(jsonb),
 operations_sync.observe_roster_evidence(text[]) TO dota_registry_pc1;
COMMIT;
