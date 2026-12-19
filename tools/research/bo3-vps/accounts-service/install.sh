#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test "$(id -u)" = 0
test "$#" = 1
echo "$1  SHA256SUMS" | sha256sum --strict -c -
base=/opt/dota-bo3-accounts
user=dota-bo3-accounts
node=/opt/dota-dl30-runtime/bin/node
test -x "$node"
test -f /var/lib/dota-bo3-watch/history.gz
umask 077
install -m 0600 /var/lib/dota-bo3-watch/history.gz history.gz
sha256sum --strict -c SHA256SUMS
previous=$(readlink -e "$base/current" || true)
if test -n "$previous"; then
  test "$(dirname "$previous")" = "$base"
  (cd "$previous" && sha256sum --strict -c SHA256SUMS --quiet)
  for unit in "$user".{service,timer}; do
    cmp "$previous/$unit" "$unit"
    cmp "$unit" "/etc/systemd/system/$unit"
  done
else
  for unit in "$user".{service,timer}; do test ! -e "/etc/systemd/system/$unit"; done
fi
if ! id "$user" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$user"
fi
test "$(getent passwd "$user" | cut -d: -f7)" = /usr/sbin/nologin
release=$base/$1
install -d -o root -g "$user" -m 0750 "$base" "$release"
install -o root -g "$user" -m 0640 service.mjs directory.json history.gz SHA256SUMS install.sh role.sql sources.sql reports.sql "$user".{service,timer} "$release/"
cd "$release"
sha256sum --strict -c SHA256SUMS --quiet
systemd-analyze verify "$release/$user.service" "$release/$user.timer"
# Keep the private package inaccessible to postgres. Supply only verified SQL on stdin.
sed '/^\\ir reports\.sql$/ {
  r reports.sql
  d
}' role.sql | runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_operations_stage
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_registry < sources.sql
runuser -u "$user" -- "$node" --input-type=module -e "import {run} from './service.mjs'; await run()"
install -m 0644 "$user".{service,timer} /etc/systemd/system/
ln -sT "$release" "$base/next-$$"
mv -Tf "$base/next-$$" "$base/current"
systemctl daemon-reload
systemctl start "$user.service"
systemctl enable --now "$user.timer"
systemctl is-active "$user.timer"
