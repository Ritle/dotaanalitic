BEGIN;
CREATE TABLE closed_qualifier_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tournament_id bigint NOT NULL CHECK(tournament_id>0),
  league_id bigint NOT NULL CHECK(league_id>0), label text NOT NULL, bracket_url text NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),
  confirmed_by uuid NOT NULL REFERENCES app_users(id), confirmed_at timestamptz NOT NULL DEFAULT now(),
  enabled boolean NOT NULL DEFAULT true, next_scan timestamptz NOT NULL DEFAULT now(),
  last_scan timestamptz, scan_status text NOT NULL DEFAULT 'pending'
);
CREATE UNIQUE INDEX closed_qualifier_active_tournament ON closed_qualifier_stages(tournament_id) WHERE enabled;
CREATE TABLE closed_qualifier_candidates (
  stage_id uuid NOT NULL REFERENCES closed_qualifier_stages(id), match_id bigint NOT NULL CHECK(match_id>0),
  PRIMARY KEY(stage_id,match_id), discovery_sha text NOT NULL, discovered_at timestamptz NOT NULL,
  next_check timestamptz NOT NULL DEFAULT now(), status text NOT NULL DEFAULT 'pending',
  verified_at timestamptz, evidence jsonb, CHECK ((status='verified')=(evidence IS NOT NULL))
);
CREATE INDEX closed_qualifier_due ON closed_qualifier_candidates(next_check) WHERE evidence IS NULL;
COMMIT;
