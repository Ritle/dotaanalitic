#!/usr/bin/env bash
set -euo pipefail

[[ "$EUID" == 0 ]] || { echo 'Run the campaign installer as root.' >&2; exit 1; }
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
account=dota-h3-collection
runtime=/opt/dota-h3-runtime/bin
target=/opt/dota-h3-replay-collection
test -x "$runtime/python3.14"
test -r "$target/run_h3_replay_collection_queue.py"
test -r /etc/credstore.encrypted/dota-h3-replay-collection.stratz.env
getent passwd "$account" >/dev/null
install -d -m 0750 -o root -g "$account" /etc/dota-h3-replay-collection/campaigns.d
install -m 0644 ../run_h3_training_campaign_queue.py ../h3_training_campaign_submissions.py "$target/"
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_registry < campaign-publisher.sql
for unit in dota-h3-training-campaign.service dota-h3-training-campaign.timer; do
    install -m 0644 "$unit" "/etc/systemd/system/$unit"
done
systemd-analyze verify /etc/systemd/system/dota-h3-training-campaign.{service,timer}
systemctl daemon-reload
systemctl enable --now dota-h3-training-campaign.timer
