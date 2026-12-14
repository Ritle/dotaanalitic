#!/usr/bin/env bash
set -euo pipefail

[[ "$EUID" == 0 ]] || { echo 'Run the queue installer as root.' >&2; exit 1; }
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
account=dota-h3-replay
runtime=/opt/dota-h3-runtime/bin/python3.14
getent passwd "$account" >/dev/null
test -x "$runtime"
"$runtime" -I -B -c 'from compression import zstd'
test -x /usr/bin/psql

install -d -m 0755 /opt/dota-h3-replay-queue
install -d -m 0750 -o root -g "$account" /etc/dota-h3-replay-queue /etc/dota-h3-replay-queue/queue.d
install -m 0644 ../run_h3_replay_queue.py /opt/dota-h3-replay-queue/run_h3_replay_queue.py
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_registry < registry-reader.sql
runuser -u "$account" -- psql -XAtqw -h /run/postgresql -d dota_registry -c 'SHOW transaction_read_only' | grep -Fx on
for unit in dota-h3-replay-queue.service dota-h3-replay-queue.timer; do
    install -m 0644 "$unit" "/etc/systemd/system/$unit"
done
systemd-analyze verify /etc/systemd/system/dota-h3-replay-queue.{service,timer}
systemctl daemon-reload
systemctl enable --now dota-h3-replay-queue.timer
