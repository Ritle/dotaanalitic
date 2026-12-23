-- Old workers can still replace a result. Ignore its check if the receipt changed.
ALTER TABLE preparation_authority.worker_results
  ADD COLUMN stage_check_sha256 text,
  ADD COLUMN stage_check_receipt_id bigint,
  ADD CONSTRAINT worker_stage_check_pair CHECK (
    (stage_check_sha256 IS NULL AND stage_check_receipt_id IS NULL) OR
    (stage_check_sha256 IS NOT NULL AND stage_check_sha256 ~ '^[0-9a-f]{64}$'
      AND stage_check_receipt_id IS NOT NULL AND stage_check_receipt_id > 0)
  );
