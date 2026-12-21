-- Descriptive snapshots only. Decisions preserve their own immutable evidence.
CREATE TABLE preparation_authority.history_coverage (
  accounts jsonb PRIMARY KEY CHECK(jsonb_array_length(accounts)=5),
  checked_at timestamptz NOT NULL CHECK(checked_at<=clock_timestamp()),
  exact_maps integer NOT NULL CHECK(exact_maps>=0),
  usable_maps integer NOT NULL CHECK(usable_maps BETWEEN 0 AND exact_maps),
  stable boolean NOT NULL CHECK(NOT stable OR usable_maps>=3),
  report jsonb NOT NULL CHECK(jsonb_typeof(report)='object')
);
REVOKE ALL ON preparation_authority.history_coverage FROM PUBLIC;

CREATE VIEW preparation_authority.history_status AS
 SELECT d.stage,d.provider_team_id,c.checked_at,c.exact_maps,c.usable_maps,c.stable
 FROM preparation_authority.history_demand d
 LEFT JOIN preparation_authority.history_coverage c USING(accounts);
REVOKE ALL ON preparation_authority.history_status FROM PUBLIC;
