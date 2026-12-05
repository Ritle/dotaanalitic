CREATE TABLE server_patch_archive_checks (
  server_version integer PRIMARY KEY CHECK (server_version > 0),
  attempts integer NOT NULL CHECK (attempts > 0),
  status text NOT NULL CHECK (status IN ('checking','unresolved','failed','rate_limited','confirmed','conflict')),
  next_check_at timestamptz NOT NULL,
  checked_at timestamptz,
  revision text CHECK (revision ~ '^[0-9a-f]{40}$'),
  steam_build_id bigint,
  patch_label text,
  steam_inf_sha256 text CHECK (steam_inf_sha256 ~ '^[0-9a-f]{64}$'),
  patch_notes_sha256 text CHECK (patch_notes_sha256 ~ '^[0-9a-f]{64}$')
);
