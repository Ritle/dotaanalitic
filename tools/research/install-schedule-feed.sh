#!/bin/sh
# Install the verified release as root, leaving activation to the operator.
set -eu
cd "$(dirname "$0")"
sha256sum --strict -c SHA256SUMS
test "$(id -u)" = 0
test -x /opt/dota-dl30-runtime/bin/node
if systemctl is-active --quiet dota-pandascore-schedule.timer || systemctl is-active --quiet dota-pandascore-schedule.service; then
  echo 'Stop the schedule timer and finish the active cycle before updating.' >&2
  exit 1
fi
if ! id dota-schedule >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin dota-schedule
fi
runuser -u postgres -- psql -X -d dota_operations_stage -f "$PWD/schedule-feed-role.sql"
runuser -u postgres -- psql -X -d dota_operations_stage -v ON_ERROR_STOP=1 \
  -c 'SET ROLE dota_operations_loader' -f "$PWD/install-schedule-feed.sql"
install -d -m 0755 /opt/dota-dl30/controls/schedule
install -m 0644 run-schedule-feed.mjs /opt/dota-dl30/controls/schedule/
runuser -u dota-schedule -- /opt/dota-dl30-runtime/bin/node /opt/dota-dl30/controls/schedule/run-schedule-feed.mjs check
install -m 0644 dota-pandascore-schedule.service dota-pandascore-schedule.timer /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/dota-pandascore-schedule.service /etc/systemd/system/dota-pandascore-schedule.timer
systemctl daemon-reload
