-- Apply after migration 108 in the operations database as the schema owner.
-- Only the two authenticated operators may call the bounded append function.
DO $grant$
DECLARE operator_name text;
BEGIN
  FOREACH operator_name IN ARRAY ARRAY['dota_registry_pc1','dota_registry_pc2'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=operator_name AND rolcanlogin AND NOT
        (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
       OR NOT pg_has_role(operator_name,'dota_preparation_reader','SET')
       OR has_table_privilege(operator_name,'preparation_authority.general_lineups','INSERT, UPDATE, DELETE, TRUNCATE')
    THEN RAISE EXCEPTION 'invalid_general_operator'; END IF;
  END LOOP;
  GRANT USAGE ON SCHEMA preparation_authority TO dota_registry_pc1,dota_registry_pc2;
  GRANT SELECT ON preparation_authority.current_general_lineups TO dota_registry_pc1,dota_registry_pc2;
  GRANT EXECUTE ON FUNCTION preparation_authority.save_general_lineup(bigint,integer,uuid,text,jsonb)
    TO dota_registry_pc1,dota_registry_pc2;
END $grant$;
