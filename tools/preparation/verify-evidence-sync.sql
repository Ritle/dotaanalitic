-- Run only on a disposable restore with the receiver installed.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database() NOT LIKE 'prep_rehearsal_%' THEN RAISE EXCEPTION 'expected disposable rehearsal'; END IF;
 IF has_function_privilege('dota_registry_pc2','operations_sync.receive_roster_evidence(jsonb)','EXECUTE') OR
    has_table_privilege('dota_registry_pc1','public.player_account_evidence','INSERT')
 THEN RAISE EXCEPTION 'unexpected access'; END IF;
END $$;
CREATE TEMP TABLE delivery_fixture AS
 SELECT l.account_id AS primary_account,jsonb_build_object('playerId',l.player_id::text,'provider','opendota',
   'externalAccountId',l.account_id,'status','verified','eventAt',NULL,'knownAt',NULL,
   'fetchedAt','2026-01-01T10:00:00.000Z','source','synthetic-test','evidenceRef','synthetic-test')::text body
 FROM public.provider_player_links l JOIN public.players p ON p.id=l.player_id AND p.opendota_account_id::text=l.account_id LIMIT 1;
GRANT SELECT ON delivery_fixture TO dota_registry_pc1;
SET ROLE dota_registry_pc1;
DO $$ DECLARE b text; k text; a text; payload jsonb;
BEGIN
 SELECT body,primary_account INTO STRICT b,a FROM delivery_fixture;
 k:=encode(sha256(convert_to(b,'UTF8')),'hex');
 payload:=jsonb_build_object('body',b,'primary',a,'digest',k);
 BEGIN
  PERFORM operations_sync.receive_roster_evidence(jsonb_build_array(payload || '{"primary":null}'));
  RAISE EXCEPTION 'unmatched account accepted';
 EXCEPTION WHEN SQLSTATE 'P1001' THEN NULL; END;
 PERFORM operations_sync.receive_roster_evidence(jsonb_build_array(payload));
 IF NOT EXISTS(SELECT 1 FROM operations_sync.missing_roster_evidence(ARRAY[k])) THEN RAISE EXCEPTION 'unobserved proof skipped'; END IF;
END $$;
-- Simulate retry after the first commit and before recording the receipt.
DO $$ DECLARE b text; k text; a text;
BEGIN
 SELECT body,primary_account INTO STRICT b,a FROM delivery_fixture;
 k:=encode(sha256(convert_to(b,'UTF8')),'hex');
 PERFORM operations_sync.receive_roster_evidence(jsonb_build_array(jsonb_build_object('body',b,'primary',a,'digest',k)));
 PERFORM operations_sync.observe_roster_evidence(ARRAY[k]);
 IF EXISTS(SELECT 1 FROM operations_sync.missing_roster_evidence(ARRAY[k])) THEN RAISE EXCEPTION 'receipt missing'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM public.player_account_evidence WHERE source='synthetic-test')<>1 THEN RAISE EXCEPTION 'proof duplication'; END IF;
END $$;
