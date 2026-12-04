#!/bin/sh
set -eu
cd "$(dirname "$0")"
sha256sum --strict -c SHA256SUMS
test "$(id -u)" = 0
test -x /opt/dota-dl30-runtime/bin/node
runuser -u postgres -- psql -X -d dota_operations_stage -f "$PWD/install-dl30-feed-results.sql"
install -d -m 0755 /opt/dota-dl30/controls/feed-results
install -m 0644 run-dl30-feed-results.mjs /opt/dota-dl30/controls/feed-results/next.mjs
mv -f /opt/dota-dl30/controls/feed-results/next.mjs /opt/dota-dl30/controls/feed-results/run-dl30-feed-results.mjs
install -m 0644 dota-dl30-valve-index.service dota-dl30-feed-results.service dota-dl30-feed-results.timer /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/dota-dl30-valve-index.service /etc/systemd/system/dota-dl30-feed-results.service /etc/systemd/system/dota-dl30-feed-results.timer
systemctl daemon-reload
systemctl enable --now dota-dl30-feed-results.timer
systemctl start dota-dl30-feed-results.service
