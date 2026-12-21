-- Immutable source evidence. Local keys belong only to the PC1 archive.
CREATE TABLE preparation_authority.pc1_owner_history (
  owner_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('binding','roles')),
  source_id bigint NOT NULL CHECK (source_id > 0),
  source_team_id bigint NOT NULL CHECK (source_team_id > 0),
  provider_team_id bigint,
  revision integer NOT NULL CHECK (revision > 0),
  request_id uuid NOT NULL,
  request jsonb NOT NULL,
  body jsonb NOT NULL,
  confirmed_at timestamptz NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, kind, source_id),
  UNIQUE (owner_id, kind, request_id),
  CHECK (confirmed_at <= imported_at),
  CHECK (CASE WHEN kind='binding' THEN
    provider_team_id IS NOT NULL AND provider_team_id > 0 AND
    body #>> '{source,tournamentId}' IS NULL AND
    jsonb_typeof(body->'players')='array' AND jsonb_array_length(body->'players')=5
  ELSE provider_team_id IS NULL AND NOT request ? 'scope' AND
    jsonb_typeof(body)='array' AND jsonb_array_length(body)=5 END IS TRUE)
);
CREATE UNIQUE INDEX pc1_binding_revision ON preparation_authority.pc1_owner_history
  (owner_id,provider_team_id,revision DESC) WHERE kind='binding';
CREATE UNIQUE INDEX pc1_role_revision ON preparation_authority.pc1_owner_history
  (owner_id,source_team_id,revision DESC) WHERE kind='roles';
CREATE TRIGGER pc1_owner_history_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON preparation_authority.pc1_owner_history FOR EACH STATEMENT
  EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
REVOKE ALL ON preparation_authority.pc1_owner_history FROM PUBLIC;

-- An archived preference never asserts attendance. Publish roles only as a full permutation.
CREATE VIEW preparation_authority.pc1_general_templates AS
WITH bindings AS (
  SELECT DISTINCT ON (owner_id,provider_team_id) *
  FROM preparation_authority.pc1_owner_history WHERE kind='binding'
  ORDER BY owner_id,provider_team_id,revision DESC
), roles AS (
  SELECT DISTINCT ON (owner_id,source_team_id) *
  FROM preparation_authority.pc1_owner_history WHERE kind='roles'
  ORDER BY owner_id,source_team_id,revision DESC
)
SELECT b.owner_id,b.provider_team_id,b.revision AS binding_revision,b.confirmed_at AS bound_at,
  CASE WHEN matched.complete THEN r.revision END AS role_revision,
  CASE WHEN matched.complete THEN r.confirmed_at END AS roles_confirmed_at,
  matched.accounts,CASE WHEN matched.complete THEN matched.lineup END AS lineup
FROM bindings b LEFT JOIN roles r USING(owner_id,source_team_id)
CROSS JOIN LATERAL (
  SELECT count(*)=5 AND count(DISTINCT p->>'playerId')=5 AND
    count(DISTINCT p->>'providerPlayerId')=5 AND count(DISTINCT p->>'accountId')=5 AND
    count(DISTINCT slot->>'rolePos')=5 AND bool_and(slot->>'rolePos' ~ '^[1-5]$') AS complete,
    jsonb_agg(pair ORDER BY p->>'providerPlayerId') AS accounts,
    jsonb_agg(pair || jsonb_build_object('role',slot->'rolePos') ORDER BY slot->>'rolePos') AS lineup
  FROM jsonb_array_elements(b.body->'players') p
  LEFT JOIN jsonb_array_elements(r.body) slot ON slot->>'playerId'=p->>'playerId'
  CROSS JOIN LATERAL (SELECT jsonb_build_object('providerPlayerId',p->>'providerPlayerId',
    'accountId',p->>'accountId') AS pair) portable
) matched;
REVOKE ALL ON preparation_authority.pc1_general_templates FROM PUBLIC;
