\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE dota_operations_loader;
SET LOCAL search_path=pg_catalog,public,pg_temp;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF current_database()<>'dota_operations_stage' OR
   to_regprocedure('operations_sync.receive_catalogue_evidence(jsonb)') IS NULL OR
   EXISTS(SELECT 1 FROM pg_namespace n,LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) g
     WHERE n.nspname IN ('public','operations_sync') AND g.privilege_type='CREATE'
       AND g.grantee NOT IN (n.nspowner,'dota_operations_loader'::regrole))
 THEN RAISE EXCEPTION 'unexpected alias destination'; END IF;
END $$;

-- A remote name is a search suggestion. Keep the original proof and clocks
-- separately. Do not impersonate a local historical observation in aliasesAsOf.
CREATE TABLE IF NOT EXISTS operations_sync.alias_receipts(
 digest text PRIMARY KEY CHECK(digest ~ '^[0-9a-f]{64}$'),
 account text NOT NULL,
 body text NOT NULL CHECK(digest=encode(sha256(convert_to(body,'UTF8')),'hex')),
 alias_id bigint NOT NULL UNIQUE REFERENCES public.player_alias_history(id),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON operations_sync.alias_receipts FROM PUBLIC,dota_registry_pc1,dota_registry_pc2;
CREATE OR REPLACE FUNCTION operations_sync.missing_player_aliases(keys text[])
RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT DISTINCT k FROM unnest(keys) k WHERE NOT EXISTS(
   SELECT FROM operations_sync.alias_receipts a WHERE a.digest=k)
$$;

CREATE OR REPLACE FUNCTION operations_sync.receive_player_aliases(batch jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE entry jsonb; p jsonb; steam text; actor_id bigint; ref text; origin text;
        hash text; row_id bigint; stamp timestamptz;
BEGIN
 IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch) NOT BETWEEN 1 AND 128
 THEN RAISE EXCEPTION 'invalid alias batch'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('operations_sync.alias_receipts',0));
 FOR entry IN SELECT value FROM jsonb_array_elements(batch) LOOP
   p:=(entry->>'body')::jsonb;
   hash:=encode(sha256(convert_to(entry->>'body','UTF8')),'hex');
   steam:=entry->>'account';
   ref:=p->>'evidenceRef';
   origin:=p->>'source';
   IF hash IS NULL OR hash IS DISTINCT FROM entry->>'digest' OR octet_length(entry->>'body')>4096
     OR coalesce(steam,'') !~ '^[1-9][0-9]{0,9}$' OR coalesce(p->>'playerId','') !~ '^[1-9][0-9]{0,18}$'
     OR jsonb_typeof(p->'alias') IS DISTINCT FROM 'string' OR length(btrim(p->>'alias')) NOT BETWEEN 1 AND 120
     OR origin IS NULL OR ref IS NULL OR length(ref)>512 OR length(origin)>512
     OR NOT coalesce(isfinite((p->>'knownAt')::timestamptz) AND (p->>'knownAt')::timestamptz<=(p->>'fetchedAt')::timestamptz
       AND (p->>'fetchedAt')::timestamptz<=now(),false)
     OR (p->>'eventAt')::timestamptz>(p->>'fetchedAt')::timestamptz
   THEN RAISE EXCEPTION 'invalid alias evidence'; END IF;
   actor_id:=(p->>'playerId')::bigint;
   IF EXISTS (SELECT FROM operations_sync.alias_receipts WHERE digest=hash AND account=steam) THEN CONTINUE; END IF;
   IF NOT EXISTS (SELECT FROM public.players WHERE id=actor_id AND opendota_account_id::text=steam)
     OR NOT EXISTS (SELECT FROM public.player_account_evidence e JOIN public.account_evidence_local_receipts r
       ON r.evidence_id=e.id AND r.database_key=public.account_evidence_database_key()
       WHERE e.player_id=actor_id AND e.external_account_id=steam AND e.link_status='verified' AND e.fetched_at<=now())
     OR EXISTS (SELECT FROM public.player_account_evidence WHERE external_account_id=steam
       AND (player_id<>actor_id OR link_status='rejected'))
     OR EXISTS (SELECT FROM public.player_external_accounts WHERE external_account_id=steam)
   THEN CONTINUE; END IF;
   IF origin='owner-reviewed-pandascore-player' AND ref ~ '^catalogue-binding:[1-9][0-9]*:pandascore:[1-9][0-9]*$' THEN
     IF NOT EXISTS (SELECT FROM public.provider_player_links WHERE player_id=actor_id AND account_id=steam
       AND external_player_id::text=split_part(ref,':',4)) THEN CONTINUE; END IF;
   ELSIF NOT (
     ((origin IN ('reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers',
                  'reviewed-current-catalogue-v1:https://api.opendota.com/api/proPlayers',
                  'reviewed-current-profile-v1:https://api.opendota.com/api/players/'||steam,
                  'reviewed-current-profile-v1:stratz:player:'||steam)
        OR origin ~ '^reviewed-single-account-v1:https://web[.]archive[.]org/web/[0-9]{14}id_/https://api[.]opendota[.]com/api/proPlayers[?]?$')
       AND ref ~ ('^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:'||steam||'$'))
     OR (origin ~ '^https://(bo3[.]gg|cyberscore[.]live|game-tournaments[.]com|ggscore[.]com)/[^?#[:space:]]+$'
       AND ref ~ ('^report-sha256:[a-f0-9]{64};replay-sha256:[a-f0-9]{64};match:[0-9]+;account:'||steam||'$'))
   ) THEN RAISE EXCEPTION 'unsupported alias origin'; END IF;
   stamp:=date_trunc('milliseconds',clock_timestamp());
   INSERT INTO public.player_alias_history(player_id,alias,source,evidence_ref,known_at,observed_at)
     VALUES(actor_id,p->>'alias','pc1-catalogue-alias-v1','sha256:'||hash,stamp,stamp) RETURNING id INTO row_id;
   INSERT INTO operations_sync.alias_receipts(digest,account,body,alias_id)
     VALUES(hash,steam,entry->>'body',row_id);
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION operations_sync.receive_player_aliases(jsonb),operations_sync.missing_player_aliases(text[])
 FROM PUBLIC,dota_registry_pc2;
GRANT EXECUTE ON FUNCTION operations_sync.receive_player_aliases(jsonb),operations_sync.missing_player_aliases(text[])
 TO dota_registry_pc1;
COMMIT;
