-- Mutable operational status, separate from immutable research evidence.
CREATE SCHEMA IF NOT EXISTS h2_monitor;
CREATE TABLE IF NOT EXISTS h2_monitor.status (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 payload_text text NOT NULL CHECK (octet_length(payload_text) BETWEEN 1 AND 16384),
 payload_sha256 text NOT NULL CHECK (payload_sha256=encode(sha256(convert_to(payload_text,'UTF8')),'hex')),
 published_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON SCHEMA h2_monitor FROM PUBLIC;
REVOKE ALL ON h2_monitor.status FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN
   ('dota-schedule','dota_operations_sync','dota_registry_pc1','dota_registry_pc2')
 LOOP
  EXECUTE format('GRANT USAGE ON SCHEMA h2_monitor TO %I',role_name);
  EXECUTE format('GRANT SELECT ON h2_monitor.status TO %I',role_name);
 END LOOP;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='dota-schedule') THEN
  GRANT INSERT,UPDATE ON h2_monitor.status TO "dota-schedule";
 END IF;
END $$;
