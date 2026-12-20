-- Forward-only operational extension. Install once in dota_operations_stage.
CREATE FUNCTION h2_monitor.history_state_v1(payload text) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog SET TimeZone='UTC' AS $$
 SELECT jsonb_build_object(
  'monitor',jsonb_build_array(j->'timer',j->'enabled',j->'service',j->'receiptError',
   CASE WHEN j#>>'{lastPoll,status}'='closed' AND NOT EXISTS(
     SELECT FROM jsonb_array_elements(j#>'{lastPoll,editions}') closed_row WHERE closed_row->>'health'<>'closed')
    THEN false WHEN j->'lastPoll' IS NULL OR j->'lastPoll'='null'::jsonb THEN true
    ELSE floor(extract(epoch FROM (j->>'observedAt')::timestamptz)*1000)-
      floor(extract(epoch FROM (j#>>'{lastPoll,checkedAt}')::timestamptz)*1000)>3900000 END),
  'sources',coalesce((SELECT jsonb_agg(jsonb_build_array(e->'key',e->'health',e->'provider',
    e->'organizer',e->'stages',e->'meetings',e->'pairs') ORDER BY e->>'key')
   FROM jsonb_array_elements(coalesce(nullif(j#>'{lastPoll,editions}','null'::jsonb),'[]'::jsonb)) e),'[]'::jsonb))
 FROM (SELECT payload::jsonb j) body
$$;
CREATE TABLE h2_monitor.history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 previous_id bigint REFERENCES h2_monitor.history(id),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 payload_text text NOT NULL CHECK(octet_length(payload_text) BETWEEN 1 AND 16384),
 payload_sha256 text NOT NULL CHECK(payload_sha256=encode(sha256(convert_to(payload_text,'UTF8')),'hex')),
 state jsonb NOT NULL CHECK(state=h2_monitor.history_state_v1(payload_text))
);
CREATE FUNCTION h2_monitor.reject_history_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'Immutable monitoring history'; END $$;
CREATE TRIGGER monitoring_history_immutable
 BEFORE UPDATE OR DELETE OR TRUNCATE ON h2_monitor.history
 FOR EACH STATEMENT EXECUTE FUNCTION h2_monitor.reject_history_change();
CREATE FUNCTION h2_monitor.record_status_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,h2_monitor AS $$
DECLARE previous h2_monitor.history%ROWTYPE; observed jsonb;
BEGIN
 observed:=h2_monitor.history_state_v1(NEW.payload_text);
 SELECT * INTO previous FROM h2_monitor.history ORDER BY id DESC LIMIT 1;
 IF previous.id IS NOT NULL AND previous.state=observed THEN RETURN NEW; END IF;
 INSERT INTO h2_monitor.history(previous_id,payload_text,payload_sha256,state)
 VALUES(previous.id,NEW.payload_text,NEW.payload_sha256,observed);
 RETURN NEW;
END $$;
CREATE TRIGGER record_h2_status_history AFTER INSERT OR UPDATE ON h2_monitor.status
 FOR EACH ROW EXECUTE FUNCTION h2_monitor.record_status_history();
REVOKE ALL ON h2_monitor.history FROM PUBLIC;
REVOKE ALL ON FUNCTION h2_monitor.record_status_history() FROM PUBLIC;
REVOKE ALL ON FUNCTION h2_monitor.reject_history_change() FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN
  ('dota-schedule','dota_operations_sync','dota_registry_pc1','dota_registry_pc2')
 LOOP
  EXECUTE format('GRANT SELECT ON h2_monitor.history TO %I',role_name);
 END LOOP;
END $$;
-- Start from the last known published snapshot. Do not invent earlier events.
INSERT INTO h2_monitor.history(previous_id,payload_text,payload_sha256,state)
 SELECT NULL,payload_text,payload_sha256,h2_monitor.history_state_v1(payload_text)
 FROM h2_monitor.status WHERE singleton;
