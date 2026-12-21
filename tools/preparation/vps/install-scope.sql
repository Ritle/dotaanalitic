\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SELECT pg_advisory_xact_lock(42133721);
DO $$ BEGIN
 IF current_user<>'postgres' OR (current_database()<>'dota_operations_stage' AND current_database() !~ '^prep_trial_[a-f0-9]{16}$')
 THEN RAISE EXCEPTION 'wrong_database'; END IF;
END $$;
SET LOCAL ROLE dota_operations_loader;
LOCK TABLE public.schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF (SELECT max(filename) FROM public.schema_migrations) IS DISTINCT FROM '110_preparation_history.sql'
 OR (SELECT checksum FROM public.schema_migrations WHERE filename='110_preparation_history.sql')
    IS DISTINCT FROM 'bbf68543b23609b5115bff39a3b321de49248ce2bcf6bb946a958bd4f4b5a626'
 THEN RAISE EXCEPTION 'schema_changed'; END IF;
END $$;
\ir 111_preparation_scope.sql
INSERT INTO public.schema_migrations(filename,checksum) VALUES('111_preparation_scope.sql',:'checksum');
GRANT SELECT,UPDATE ON preparation_authority.discovery TO "dota-preparation";
GRANT INSERT,SELECT ON preparation_authority.extra_pages TO "dota-preparation";
GRANT SELECT ON preparation_authority.latest_pins,preparation_authority.stage_scope
 TO "dota-preparation",dota_registry_pc1,dota_registry_pc2;
GRANT SELECT ON preparation_authority.discovery TO dota_registry_pc1,dota_registry_pc2;
GRANT INSERT(stage,revision,until_at) ON preparation_authority.stage_pins TO dota_registry_pc1,dota_registry_pc2;
COMMIT;
