-- Dedicated descriptive database only. Never write into model or operational tables.
CREATE TABLE history_gap_index (
 account_id bigint PRIMARY KEY CHECK(account_id BETWEEN 1 AND 4294967295),
 cutoff_at timestamptz NOT NULL, fetched_at timestamptz NOT NULL CHECK(fetched_at>=cutoff_at),
 source_sha text NOT NULL CHECK(source_sha ~ '^[0-9a-f]{64}$'),
 candidates jsonb NOT NULL CHECK(jsonb_array_length(candidates)<=60)
);
CREATE TABLE history_gap_attempts (
 match_id bigint PRIMARY KEY REFERENCES descriptive_feed_allowed_maps(match_id),
 status text NOT NULL CHECK(status IN ('imported','existing','invalid','deferred')),
 checked_at timestamptz NOT NULL DEFAULT clock_timestamp(), retry_at timestamptz NOT NULL,
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object')
);
CREATE TABLE history_gap_cycles (
 checked_at timestamptz PRIMARY KEY DEFAULT clock_timestamp(), summary jsonb NOT NULL
);
-- Same contract as PostgresProviderBudget, isolated from the working database.
CREATE TABLE provider_quotas (
 provider text PRIMARY KEY CHECK(provider='opendota'),
 next_request_at timestamptz NOT NULL DEFAULT '-infinity', blocked_until timestamptz NOT NULL DEFAULT '-infinity',
 minute_start timestamptz NOT NULL,day_start timestamptz NOT NULL,month_start timestamptz NOT NULL,
 minute_used integer NOT NULL DEFAULT 0 CHECK(minute_used>=0),
 day_used integer NOT NULL DEFAULT 0 CHECK(day_used>=0),
 month_used integer NOT NULL DEFAULT 0 CHECK(month_used>=0)
);
REVOKE ALL ON history_gap_index,history_gap_attempts,history_gap_cycles,provider_quotas FROM PUBLIC;
