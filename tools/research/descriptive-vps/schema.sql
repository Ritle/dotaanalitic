-- Dedicated descriptive database only. Not an application migration or model input.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE TABLE descriptive_archive_control (
 singleton boolean PRIMARY KEY CHECK(singleton), revision integer NOT NULL CHECK(revision=1),
 purpose text NOT NULL CHECK(purpose='descriptive-only')
);
INSERT INTO descriptive_archive_control VALUES(true,1,'descriptive-only');
CREATE TABLE patches(id bigint PRIMARY KEY,label text NOT NULL);
CREATE TABLE matches (
 id bigint PRIMARY KEY CHECK(id>0),started_at timestamptz NOT NULL,duration_seconds integer NOT NULL CHECK(duration_seconds>0),
 radiant_win boolean NOT NULL,is_pro boolean NOT NULL CHECK(is_pro),ingest_state text NOT NULL CHECK(ingest_state IN ('accepted','conflict')),
 patch_id bigint REFERENCES patches(id)
);
CREATE TABLE match_players (
 match_id bigint REFERENCES matches(id),player_slot smallint CHECK(player_slot IN (0,1,2,3,4,128,129,130,131,132)),
 source_account_id bigint NOT NULL CHECK(source_account_id BETWEEN 1 AND 4294967295),hero_id integer NOT NULL CHECK(hero_id>0),
 PRIMARY KEY(match_id,player_slot),UNIQUE(match_id,source_account_id),UNIQUE(match_id,hero_id)
);
CREATE INDEX descriptive_account ON match_players(source_account_id,match_id);
CREATE TABLE provider_ingest_receipts (
 id bigserial PRIMARY KEY,provider text NOT NULL CHECK(provider='opendota'),provider_match_id text NOT NULL,
 canonical_match_id bigint UNIQUE NOT NULL REFERENCES matches(id),status text NOT NULL CHECK(status='accepted'),
 fetched_at timestamptz NOT NULL,payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[0-9a-f]{64}$'),source_payload jsonb NOT NULL,
 CHECK(provider_match_id=canonical_match_id::text)
);
CREATE TABLE reviewed_server_patch(server_version integer PRIMARY KEY CHECK(server_version>0),patch_label text NOT NULL,evidence_ref text NOT NULL);
CREATE TABLE replay_patch_lookup (
 match_id bigint PRIMARY KEY REFERENCES matches(id),cluster integer NOT NULL CHECK(cluster BETWEEN 1 AND 9999),
 salt bigint NOT NULL CHECK(salt BETWEEN 1 AND 4294967295),attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_check_at timestamptz NOT NULL DEFAULT now(),provider_blocked_until timestamptz,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','retry','unavailable','header_read')),
 server_version integer,header_sha256 text CHECK(header_sha256 ~ '^[0-9a-f]{64}$'),fetched_at timestamptz,
 CHECK((status='header_read')=(server_version IS NOT NULL AND header_sha256 IS NOT NULL AND fetched_at IS NOT NULL))
);
CREATE INDEX replay_patch_pending ON replay_patch_lookup(next_check_at) WHERE status IN ('pending','retry');
CREATE TABLE reviewed_map_patch (
 match_id bigint PRIMARY KEY REFERENCES matches(id),patch_label text NOT NULL,server_version integer NOT NULL CHECK(server_version>0),
 header_sha256 text NOT NULL CHECK(header_sha256 ~ '^[0-9a-f]{64}$'),reviewed_at timestamptz NOT NULL,evidence_ref text NOT NULL
);
CREATE TABLE server_patch_archive_checks (
 server_version integer PRIMARY KEY CHECK(server_version>0),attempts integer NOT NULL CHECK(attempts>0),
 status text NOT NULL CHECK(status IN ('checking','unresolved','failed','rate_limited','confirmed','conflict')),
 next_check_at timestamptz NOT NULL,checked_at timestamptz,revision text CHECK(revision ~ '^[0-9a-f]{40}$'),
 steam_build_id bigint,patch_label text,steam_inf_sha256 text CHECK(steam_inf_sha256 ~ '^[0-9a-f]{64}$'),
 patch_notes_sha256 text CHECK(patch_notes_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE TABLE descriptive_archive_batches (
 sha256 text PRIMARY KEY CHECK(sha256 ~ '^[0-9a-f]{64}$'),imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 map_count integer NOT NULL CHECK(map_count>0),snapshot_text text NOT NULL
);
