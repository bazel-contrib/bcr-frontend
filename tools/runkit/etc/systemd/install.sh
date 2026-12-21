# shellcheck shell=bash

worker_target=bazel-execution-workers.target
worker_unit=bazel-execution-worker@.service
worker_cache_unit=bazel-execution-worker-cache.service

start_services() {
  local service services=(bazel-backend.service)
  if [[ -n $relay ]]; then services+=(bazel-execution-gateway.service); fi
  need systemctl
  systemctl --user show-environment >/dev/null
  if [[ -z $relay && -f "$units/bazel-execution-gateway.service" ]]; then
    systemctl --user disable --now bazel-execution-gateway.service
  fi
  for service in "${services[@]}"; do install_unit "$service"; done
  systemctl --user daemon-reload
  systemctl --user enable "${services[@]}"
  systemctl --user restart "${services[@]}"
}

worker_services_active() {
  systemctl --user is-active --quiet "$worker_target" 2>/dev/null
}

worker_services_installed() {
  [[ -f "$units/$worker_target" ]]
}

stop_worker_services() {
  systemctl --user stop "$worker_target"
}

configure_worker_services() {
  local worker
  need systemctl
  systemctl --user show-environment >/dev/null || return
  install_unit "$worker_unit" || return
  install_unit "$worker_cache_unit" || return
  install_unit "$worker_target" || return
  mkdir -p -- "$units/$worker_target.d" || return
  {
    printf '[Unit]\n'
    if ((${worker_cache_gib:-0})); then
      printf 'Wants=%s\n' "$worker_cache_unit"
    fi
    for ((worker=1; worker<=worker_count; worker++)); do
      printf 'Wants=bazel-execution-worker@%s.service\n' "$worker"
    done
  } > "$units/$worker_target.d/worker-count.conf" || return
  systemctl --user daemon-reload
}

install_worker_services() {
  configure_worker_services || return
  systemctl --user enable "$worker_target"
}

start_worker_services() {
  systemctl --user start "$worker_target"
}

worker_services_status() {
  local services=("$worker_target") line dropin="$units/$worker_target.d/worker-count.conf"
  worker_services_installed || { printf 'Worker services are not installed.\n'; return 1; }
  if [[ -f $dropin ]]; then
    while IFS= read -r line; do
      if [[ $line = Wants=* ]]; then services+=("${line#Wants=}"); fi
    done < "$dropin"
  fi
  systemctl --user --no-pager status "${services[@]}"
}

uninstall_worker_services() {
  systemctl --user disable "$worker_target" || return
  rm -f -- "$units/$worker_target" "$units/$worker_unit" "$units/$worker_cache_unit" \
    "$units/$worker_target.d/worker-count.conf" || return
  rmdir -- "$units/$worker_target.d" 2>/dev/null || true
  systemctl --user daemon-reload
}
