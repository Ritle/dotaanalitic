#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "$EUID" == 0 && $# == 3 ]] || { echo 'Run the pilot installer through sudo with its three arguments.' >&2; exit 1; }
archive=$1
archive_sha=$2
report_sha=$3
[[ "$archive_sha" =~ ^[0-9a-f]{64}$ && "$report_sha" =~ ^[0-9a-f]{64}$ ]] || exit 1
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum --check --status -

batch=dreamleague25-6312-eighth
account=dota-h3-replay
install_dir=/opt/dota-h3-replay
state_dir=/var/lib/dota-h3-replay
runtime=/opt/dota-h3-runtime
cache_name=h3-$batch
report="$state_dir/s3-04-h3-$batch.json"
service="dota-h3-replay@$batch.service"
timer="dota-h3-replay@$batch.timer"

exec 9>/run/lock/dota-h3-replay-install.lock
flock -n 9
stage=$(mktemp -d /opt/.dota-h3-pilot.XXXXXXXX)
cache_stage=
trap 'if [[ -n "$cache_stage" ]]; then rm -rf -- "$cache_stage"; fi; rm -rf -- "$stage"' EXIT

install -d -m 0755 "$runtime" "$runtime/bin"
if [[ ! -x "$runtime/bin/python3.14" ]]; then
    if command -v python3.14 >/dev/null; then
        ln -s "$(command -v python3.14)" "$runtime/bin/python3.14"
    else
        [[ $(uname -m) == x86_64 ]] || { echo 'Preinstall Python 3.14 for this CPU architecture.' >&2; exit 1; }
        asset='cpython-3.14.11+20261211-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz'
        curl --fail --location --silent --show-error --retry 2 --max-time 180 \
            "https://github.com/astral-sh/python-build-standalone/releases/download/20261211/$asset" \
            --output "$stage/python.tar.gz"
        printf '%s  %s\n' aaa35bdf0d0e1319bebdeb87b480c990ad47aecf3d76ac20bcfcb4f482907aaa "$stage/python.tar.gz" |
            sha256sum --check --status -
        [[ ! -e "$runtime/cpython-3.14.11" ]] || { echo 'Python runtime directory already exists.' >&2; exit 1; }
        tar --extract --gzip --no-same-owner --file "$stage/python.tar.gz" --directory "$stage"
        "$stage/python/bin/python3.14" -c 'from compression import zstd'
        chmod -R a+rX "$stage/python"
        mv -T -- "$stage/python" "$runtime/cpython-3.14.11"
        ln -s "$runtime/cpython-3.14.11/bin/python3.14" "$runtime/bin/python3.14"
    fi
fi
"$runtime/bin/python3.14" -c 'from compression import zstd'
if [[ ! -x "$runtime/bin/node" ]]; then
    node=/opt/dota-dl30-runtime/bin/node
    if [[ ! -x "$node" ]]; then
        node=$(command -v node) || { echo 'Node.js 22+ is required on the VPS.' >&2; exit 1; }
    fi
    "$node" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
    ln -s "$node" "$runtime/bin/node"
fi
"$runtime/bin/node" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'

getent passwd "$account" >/dev/null ||
    useradd --system --user-group --shell /usr/sbin/nologin "$account"
runuser -u "$account" -- "$runtime/bin/python3.14" -c 'from compression import zstd'
runuser -u "$account" -- "$runtime/bin/node" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
install -d -m 0700 -o "$account" -g "$account" "$state_dir"
install -d -m 0700 /etc/dota-h3-replay
# The frozen pilot includes every requested receipt and does not need a token.
if [[ ! -e /etc/dota-h3-replay/stratz.env ]]; then
    install -m 0600 /dev/null /etc/dota-h3-replay/stratz.env
fi

prepared="$stage/worktree"
mkdir -- "$prepared"
tar --extract --gzip --no-same-owner --file "$archive" --directory "$prepared"
(cd "$prepared" && sha256sum --check --status SHA256SUMS)
if [[ -e "$install_dir" ]]; then
    cmp -- "$prepared/SHA256SUMS" "$install_dir/SHA256SUMS"
    (cd "$install_dir" && sha256sum --check --status SHA256SUMS)
else
    seed="$prepared/.tools/$cache_name"
    if [[ -e "$state_dir/$cache_name" ]]; then
        for file in "$seed"/*; do
            cmp -- "$file" "$state_dir/$cache_name/${file##*/}"
        done
    else
        cache_stage=$(mktemp -d "$state_dir/.seed.XXXXXXXX")
        cp -a -- "$seed/." "$cache_stage/"
        chown -R "$account:$account" "$cache_stage"
        mv -T -- "$cache_stage" "$state_dir/$cache_name"
        cache_stage=
    fi
    mv -- "$seed" "$stage/seed"
    ln -s "$state_dir/$cache_name" "$seed"
    chgrp -R "$account" "$prepared"
    chmod -R g+rX,o-rwx "$prepared"
    mv -T -- "$prepared" "$install_dir"
fi

for unit in "$install_dir"/tools/research/h3-replay-systemd/*; do
    target=/etc/systemd/system/${unit##*/}
    if [[ -e "$target" ]]; then cmp -- "$unit" "$target"; else install -m 0644 "$unit" "$target"; fi
done
systemctl daemon-reload
systemd-analyze verify "$service" "$timer"
systemctl start "$service"
printf '%s  %s\n' "$report_sha" "$report" | sha256sum --check -
systemctl enable --now "$timer"
