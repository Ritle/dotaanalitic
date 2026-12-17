#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
base=/opt/dota-h3-discovery
config=/etc/dota-h3-replay-collection/discovery.json
install -d -m 0755 "$base"
release=$(mktemp -d "$base/release.XXXXXXXX")
chmod 0755 "$release"
install -m 0644 ../*.py ../*.json ../capture-h3-ewc-clocks.mjs "$release/"
install -m 0644 ../h3-kernel.mjs "$release/"
chgrp dota-h3-collection "$release/h3-late-inputs.json"
chmod 0640 "$release/h3-late-inputs.json"
test -x /opt/dota-h3-runtime/bin/node
test -s /etc/credstore.encrypted/dota-h3-replay-collection.stratz.env
install -m 0644 ../../../docs/evidence/h2-january-joint-window-owner-selection-20261211.json "$release/"
if [[ ! -e "$config" ]]; then
    install -o root -g dota-h3-collection -m 0640 discovery.json "$config"
fi
runuser -u dota-h3-collection -- /opt/dota-h3-runtime/bin/python3.14 -IB -c \
    "import sys; sys.path.insert(0,sys.argv[1]); from run_h3_discovery import read_config,Path; read_config(Path(sys.argv[2]))" "$release" "$config"
systemd-analyze verify "$PWD/dota-h3-discovery.service" "$PWD/dota-h3-discovery.timer"
runuser -u postgres -- psql -Xq -v ON_ERROR_STOP=1 -d dota_registry < discovery-guard.sql
ln -s "$release" "$release.link"
mv -Tf "$release.link" "$base/current"
install -m 0644 dota-h3-discovery.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dota-h3-discovery.timer
systemctl start dota-h3-discovery.service
systemctl list-timers --no-pager dota-h3-discovery.timer
