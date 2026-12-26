#!/usr/bin/env bash
# Run as root on the private VPS after unpacking a verified code-only package.
set -euo pipefail
umask 077
test "$#" = 2
[[ "$1" =~ ^[a-f0-9]{64}$ && "$2" =~ ^[a-f0-9]{64}$ ]]
test "$(id -u)" = 0
base=/opt/dota-preparation
release=$base/$1
old=$base/$2
test "$(readlink -e "$base/current")" = "$old"
cd "$release"
sha256sum --strict --quiet -c SHA256SUMS
test -s /etc/credstore.encrypted/dota-h3-replay-collection.stratz.env
test ! -e /etc/systemd/system/dota-preparation.service.d/account-roles.conf
test "$(runuser -u postgres -- psql -X -qAt -d dota_operations_stage -c 'SELECT max(filename) FROM schema_migrations')" = 117_account_five_worker.sql
systemctl is-active --quiet dota-preparation.timer
trap 'systemctl start dota-preparation.timer' EXIT
systemctl stop dota-preparation.timer
test "$(systemctl show dota-preparation.service -p ActiveState --value)" = inactive
backup=$(mktemp -d /var/backups/dota-account-roles-XXXXXXXX)
chmod 700 "$backup"
runuser -u postgres -- pg_dump --format=custom dota_operations_stage > "$backup/before-118.dump"
runuser -u postgres -- pg_dump --schema-only --format=custom dota_descriptive_history > "$backup/archive-schema.dump"
pg_restore --list "$backup/before-118.dump" > "$backup/archive-list.txt"
test -s "$backup/archive-list.txt"
cat > "$backup/owner-fingerprints.sql" <<'SQL'
BEGIN READ ONLY;
SET LOCAL timezone='UTC';
SELECT 'account_five_selections',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM preparation_authority.account_five_selections t;
SELECT 'general_lineups',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM preparation_authority.general_lineups t;
SELECT 'provider_player_links',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM public.provider_player_links t;
SELECT 'owner_lineup_templates',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM public.owner_lineup_templates t;
SELECT 'expected_roster_catalogue_bindings',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM public.expected_roster_catalogue_bindings t;
COMMIT;
SQL
fingerprint(){ runuser -u postgres -- psql -X -qAt -v ON_ERROR_STOP=1 -d dota_operations_stage < "$backup/owner-fingerprints.sql"; }
fingerprint > "$backup/owner-before.tsv"
runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -d dota_operations_stage -f "$release/install-account-roles.sql" > "$backup/install.txt"
runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -d dota_descriptive_history -f "$release/account-role-archive.sql" > "$backup/archive-install.txt"
fingerprint > "$backup/owner-after-ddl.tsv"
cmp "$backup/owner-before.tsv" "$backup/owner-after-ddl.tsv"
install -d -m 755 /etc/systemd/system/dota-preparation.service.d
install -m 644 "$release/dota-preparation-roles.conf" /etc/systemd/system/dota-preparation.service.d/account-roles.conf
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/dota-preparation.service
test ! -e "$base/next-account-roles"
ln -sT "$release" "$base/next-account-roles"
mv -Tf "$base/next-account-roles" "$base/current"
# Keep old code and backups. Never restore an old dump over concurrent owner edits.
python3 - "$backup" "$old" "$release" <<'PY'
import sys,hashlib,json,pathlib,datetime
b=pathlib.Path(sys.argv[1]); dump=b/'before-118.dump'
report={'format':'account-role-worker-rollout-v1','phase':'installed','checkedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'backup':str(dump),'backupBytes':dump.stat().st_size,'backupSha256':hashlib.sha256(dump.read_bytes()).hexdigest(),'previousRelease':sys.argv[2],'release':sys.argv[3],'ownerUnchangedAfterDdl':True,'migration':'118_account_role_jobs.sql'}
(b/'install-receipt.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps(report))
PY
