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
