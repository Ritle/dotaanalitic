#!/bin/sh
set -eu
cd "$(dirname "$0")"
sha256sum --strict -c SHA256SUMS
test "$(id -u)" = 0
test -x /opt/dota-dl30-runtime/bin/node
if ! id dota-bo3-prepare >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin dota-bo3-prepare
fi
runuser -u postgres -- psql -X -d dota_operations_stage -f "$PWD/dl30-feed-inputs.sql"
install -d -m 0755 /opt/dota-dl30/controls/feed-inputs /etc/systemd/system/dota-pandascore-schedule.service.d
install -m 0644 dl30-feed-inputs.mjs /opt/dota-dl30/controls/feed-inputs/dl30-feed-inputs.next
mv -f /opt/dota-dl30/controls/feed-inputs/dl30-feed-inputs.next /opt/dota-dl30/controls/feed-inputs/dl30-feed-inputs.mjs
install -m 0644 run-dl30-feed-inputs.mjs /opt/dota-dl30/controls/feed-inputs/run-dl30-feed-inputs.next
mv -f /opt/dota-dl30/controls/feed-inputs/run-dl30-feed-inputs.next /opt/dota-dl30/controls/feed-inputs/run-dl30-feed-inputs.mjs
install -m 0644 dota-dl30-feed-inputs.service /etc/systemd/system/
install -m 0644 prepare-on-schedule.conf /etc/systemd/system/dota-pandascore-schedule.service.d/
systemd-analyze verify /etc/systemd/system/dota-dl30-feed-inputs.service /etc/systemd/system/dota-pandascore-schedule.service
systemctl daemon-reload
systemctl start dota-dl30-feed-inputs.service
