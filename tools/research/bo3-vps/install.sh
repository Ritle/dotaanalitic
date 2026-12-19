#!/bin/bash
# New, isolated release. Leave any earlier installation untouched.
set -euo pipefail
cd "$(dirname "$0")"
test "$(id -u)" = 0
sha256sum --strict -c SHA256SUMS
node=/opt/dota-dl30-runtime/bin/node
test -x "$node"
base=/opt/dota-bo3-watch
data=/var/lib/dota-bo3-watch
test ! -e "$base/current"
for name in dota-bo3-{watch,alert}.{service,timer}; do test ! -e "/etc/systemd/system/$name"; done
if ! id dota-bo3-watch >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin dota-bo3-watch
fi
test "$(getent passwd dota-bo3-watch | cut -d: -f7)" = /usr/sbin/nologin
release=$base/$(sha256sum SHA256SUMS | cut -d' ' -f1)
install -d -m 0755 "$base" "$release"
install -m 0644 monitor.mjs SHA256SUMS check.sh install.sh *.sql dota-bo3-*.{service,timer} "$release/"
cd "$release"
sha256sum --strict -c SHA256SUMS
"$node" --input-type=module -e "import {run} from './monitor.mjs'; if(typeof run!=='function') process.exit(1)"
install -d -o root -g dota-bo3-watch -m 0750 "$data"
digest=bafee7d5ad05a0d2a0d1a1eefd98820abd101f350627cadd0210deb8253fcdc1
runuser -u postgres -- psql -XAt -v ON_ERROR_STOP=1 -d dota_registry \
  -c "SELECT encode(body,'hex') FROM research_artifacts WHERE sha256='$digest' AND octet_length(body)=776292" \
  | xxd -r -p > "$data/history.tmp"
echo "$digest  $data/history.tmp" | sha256sum --strict -c -
install -o root -g dota-bo3-watch -m 0640 "$data/history.tmp" "$data/history.gz"
unlink "$data/history.tmp"
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_operations_stage -f role.sql
systemd-analyze verify "$release"/dota-bo3-*.{service,timer}
ln -sT "$release" "$base/current"
install -m 0644 dota-bo3-*.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl start dota-bo3-watch.service
systemctl enable --now dota-bo3-watch.timer dota-bo3-alert.timer
systemctl start dota-bo3-alert.service
systemctl is-active dota-bo3-watch.timer dota-bo3-alert.timer
