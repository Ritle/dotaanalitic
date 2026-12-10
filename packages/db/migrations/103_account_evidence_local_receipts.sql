-- Source clocks travel with a proof. A local receipt witnesses the already committed row.
-- A logical restore in another cluster or database must obtain its own receipts.
CREATE FUNCTION account_evidence_database_key() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT c.system_identifier::text || ':' || d.oid::text
  FROM pg_catalog.pg_control_system() c, pg_catalog.pg_database d WHERE d.datname=current_database()
$$;
ALTER TABLE player_account_evidence ADD COLUMN writer_xid xid8, ADD COLUMN writer_database_key text;
CREATE FUNCTION stamp_account_evidence_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.writer_xid := pg_current_xact_id();
  NEW.writer_database_key := account_evidence_database_key();
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_account_evidence_writer BEFORE INSERT ON player_account_evidence
  FOR EACH ROW EXECUTE FUNCTION stamp_account_evidence_writer();

CREATE TABLE account_evidence_local_receipts (
  database_key text NOT NULL,
  evidence_id bigint NOT NULL REFERENCES player_account_evidence(id),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (database_key, evidence_id)
);
CREATE FUNCTION stamp_local_account_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.database_key := account_evidence_database_key();
  IF NOT EXISTS (SELECT 1 FROM player_account_evidence
      WHERE id=NEW.evidence_id AND (writer_database_key IS DISTINCT FROM NEW.database_key
        OR writer_xid IS DISTINCT FROM pg_current_xact_id())) THEN
    RAISE EXCEPTION 'account_evidence_not_yet_committed' USING ERRCODE='23514';
  END IF;
  NEW.observed_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_local_account_receipt BEFORE INSERT ON account_evidence_local_receipts
  FOR EACH ROW EXECUTE FUNCTION stamp_local_account_receipt();
CREATE TRIGGER trg_local_account_receipt_immutable BEFORE UPDATE OR DELETE ON account_evidence_local_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_ingest_evidence_immutable();
CREATE TRIGGER trg_local_account_receipt_no_truncate BEFORE TRUNCATE ON account_evidence_local_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION guard_ingest_evidence_immutable();

CREATE FUNCTION observe_local_account_evidence() RETURNS void LANGUAGE sql AS $$
  INSERT INTO account_evidence_local_receipts (evidence_id)
    SELECT p.id FROM player_account_evidence p
    WHERE NOT EXISTS (SELECT 1 FROM account_evidence_local_receipts r
      WHERE r.database_key=account_evidence_database_key() AND r.evidence_id=p.id)
    ORDER BY p.id ON CONFLICT DO NOTHING
$$;
-- The migration can attest presence now, not the original arrival time of an older proof.
SELECT observe_local_account_evidence();
