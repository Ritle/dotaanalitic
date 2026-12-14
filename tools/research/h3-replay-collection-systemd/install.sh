#!/usr/bin/env bash
set -euo pipefail

[[ "$EUID" == 0 ]] || { echo 'Run the collection installer as root.' >&2; exit 1; }
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
account=dota-h3-collection
runtime=/opt/dota-h3-runtime/bin
"$runtime/python3.14" -I -B -c 'from compression import zstd'
"$runtime/node" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
test -x /usr/bin/psql
getent passwd "$account" >/dev/null ||
    useradd --system --user-group --shell /usr/sbin/nologin "$account"

install -d -m 0755 /opt/dota-h3-replay-collection
install -d -m 0750 -o root -g "$account" /etc/dota-h3-replay-collection /etc/dota-h3-replay-collection/queue.d
credentials=/etc/credstore.encrypted
token_file="$credentials/dota-h3-replay-collection.stratz.env"
[[ -d "$credentials" ]] || install -d -m 0700 "$credentials"
if [[ ! -e "$token_file" ]]; then
    stage=$(mktemp "$credentials/.h3-collection.XXXXXXXX")
    trap 'rm -f -- "$stage"' EXIT
    printf 'STRATZ_API_TOKEN=\n' |
        systemd-creds encrypt --with-key=host --name=stratz.env - - > "$stage"
    ln -T -- "$stage" "$token_file"
fi
install -m 0644 ../run_h3_replay_queue.py ../run_h3_replay_collection_queue.py /opt/dota-h3-replay-collection/
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_registry < registry-reader.sql
runuser -u "$account" -- psql -XAtqw -h /run/postgresql -d dota_registry -c 'SHOW transaction_read_only' | grep -Fx on
for unit in dota-h3-replay-collection.service dota-h3-replay-collection.timer; do
    install -m 0644 "$unit" "/etc/systemd/system/$unit"
done
systemd-analyze verify /etc/systemd/system/dota-h3-replay-collection.{service,timer}
systemctl daemon-reload
systemctl enable --now dota-h3-replay-collection.timer
