-- Full validation evidence belongs to the same transaction as the completed command.
-- No existing projection/writer is switched by installing this migration.
CREATE TABLE preparation_authority.validation_receipts (
 owner_id uuid NOT NULL,
 request_id uuid NOT NULL,
 input jsonb NOT NULL CHECK(jsonb_typeof(input)='object'),
 evidence_text text NOT NULL CHECK(octet_length(evidence_text) BETWEEN 2 AND 8388608),
 evidence_sha256 text NOT NULL CHECK(evidence_sha256=encode(sha256(convert_to(evidence_text,'UTF8')),'hex')),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(owner_id,request_id),
 FOREIGN KEY(owner_id,request_id) REFERENCES preparation_authority.requests(owner_id,request_id)
);
CREATE TRIGGER preparation_validation_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
 ON preparation_authority.validation_receipts FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
REVOKE ALL ON preparation_authority.validation_receipts FROM PUBLIC;
