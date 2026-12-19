#!/bin/sh
set -eu
# Separate from the JS release. A broken collector must not suppress the alert.
if ! systemctl is-active --quiet dota-bo3-watch.timer; then
  reason=timer_disabled
elif systemctl is-failed --quiet dota-bo3-watch.service; then
  reason=collector_failed
else
  reason=ok
fi
event=$(PGOPTIONS="-c bo3_watch.runtime=$reason" psql -XAt -v ON_ERROR_STOP=1 -d dota_operations_stage -f watch.sql)
case "$event" in
  '') ;;
  ok*) echo "bo3_watch_recovered" ;;
  *) echo "<3>bo3_watch_alert $event" ;;
esac
