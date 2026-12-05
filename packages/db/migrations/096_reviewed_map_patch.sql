-- Per-map retrospective evidence; the independent research corpus is never imported as matches.
CREATE TABLE reviewed_map_patch (
  match_id bigint PRIMARY KEY CHECK (match_id > 0),
  patch_label text NOT NULL,
  server_version integer NOT NULL CHECK (server_version > 0),
  header_sha256 text NOT NULL CHECK (header_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_at timestamptz NOT NULL,
  evidence_ref text NOT NULL
);

-- The report became available at its first committed revision.
INSERT INTO reviewed_map_patch(match_id, patch_label, server_version, header_sha256, reviewed_at, evidence_ref)
SELECT id, '7.42a', server_version, header_sha256, '2026-12-05T14:27:47Z'::timestamptz,
       'ebbbf1d5:docs/evidence/s3-09-bo3-742a-replay-headers.json'
FROM (VALUES
  (9107528607::bigint, 6997, '01c3603921acc585ecd89bdfaca9153a43661e639e6361422c3aa0e7ef3d8d69'),
  (9107641265::bigint, 6997, '00f50511446027152c88719e4f0a90c638d348b32021059d2ee7daf47100c7cb'),
  (9107740595::bigint, 6997, 'be62625c92342694ce1bba3e86c32f5af4b42f5ac0cb2c58bc71c185c7c5d7b5'),
  (9107847360::bigint, 6997, '79aa41106827ec992521214fba31a19bf8ae89602e09be662cdb346af73bb013'),
  (9107983470::bigint, 6997, 'bce5ce204e31fa69475fb65148eb3f68d17a1b483e1a3c789437ee08c6eb92fd'),
  (9109105100::bigint, 6997, 'de99aacf1e05ed45aca35da90e13d97727a9a9c940f772595bc1fea967fdfbaa'),
  (9109229252::bigint, 6997, '50fd120f4df3d3dda30fe118b3b400a2cf459b9c69f419f02f3ea5851ddb6d91'),
  (9110288553::bigint, 6997, '9452a7676cb9da78422bf19b385b08dea2593aa5792da77603dd24930eb3f21e'),
  (9114258304::bigint, 6999, 'bf130810633ec45d86b47492b19dd3ea2d69600cd87f4bf4b901c72606c6d329'),
  (9114349973::bigint, 6999, 'a387f4194f862ff01350ff7896f370a880a3cf28dd04750fb28253376fc7b52b'),
  (9114444607::bigint, 6999, '35cd096382e7b0a5c028f9ef18ec6646091a2cf1243173c5189166649e5e0548'),
  (9114697091::bigint, 6999, 'e1764220e32eba1453b7300e019c1af35b3e4af38772af2c4032524ccbe09ef0'),
  (9114810645::bigint, 6999, 'a88fe31f3e62550a31a9c57af6dbe0f8cbe7c1e07719d4e0a1ce09a246343e35')
) AS reviewed(id, server_version, header_sha256);
