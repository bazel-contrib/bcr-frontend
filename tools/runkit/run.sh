#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/setup-common.sh"
source "$kit/etc/install-services.sh"

require_user
[[ $# -eq 0 ]] || die "Usage: ./run.sh"
lock_setup workers
load_worker_config
if worker_services_active; then
  die "Stop the worker services with ./svc.sh stop before running in the foreground."
fi

worker_pids=()
cache_pid=
timer=
stop_code=0
stop_foreground() {
  local result=$? pid
  trap '' INT TERM HUP
  if [[ -n $timer ]]; then
    kill -TERM "$timer" 2>/dev/null || true
    wait "$timer" 2>/dev/null || true
  fi
  for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
    wait "$pid" 2>/dev/null || true
  done
  if [[ -n $cache_pid ]]; then
    kill -TERM "$cache_pid" 2>/dev/null || true
    wait "$cache_pid" 2>/dev/null || true
  fi
  release_setup
  exit "$result"
}

# Give children their own process groups so terminal signals reach the
# supervisor first. Workers can drain while the cache is still running.
set -m
trap stop_foreground EXIT
trap 'stop_code=130' INT
trap 'stop_code=143' TERM
trap 'stop_code=129' HUP

if (("${worker_cache_gib:-0}" > 0 && stop_code == 0)); then
  "$kit/bin/run-service" worker-cache &
  cache_pid=$!
fi
for ((slot=1; slot<=worker_count && stop_code==0; slot++)); do
  "$kit/bin/run-service" worker "$slot" &
  worker_pids+=("$!")
done
printf 'Running %s worker slot(s) in the foreground. Press Ctrl-C to stop.\n' "$worker_count"

while ((stop_code == 0)); do
  for pid in ${worker_pids[@]+"${worker_pids[@]}"} ${cache_pid:+"$cache_pid"}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      status=0
      wait "$pid" || status=$?
      if ((stop_code)); then exit "$stop_code"; fi
      printf 'Worker group process %s exited with status %s. Stopping the group.\n' "$pid" "$status" >&2
      exit "$((status == 0 ? 1 : status))"
    fi
  done
  sleep 1 &
  timer=$!
  wait "$timer" || true
  if ((stop_code == 0)); then timer=; fi
done
exit "$stop_code"
