# shellcheck shell=bash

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
  systemctl --user is-active --quiet bazel-execution-workers.target
}

stop_worker_services() {
  systemctl --user show-environment >/dev/null || return
  # Stop old instances before changing the target so removed slots stay stopped.
  if worker_services_active; then
    systemctl --user stop bazel-execution-workers.target
  fi
}

start_worker_services() {
  local target=bazel-execution-workers.target worker
  install_unit bazel-execution-worker@.service || return
  install_unit bazel-execution-worker-cache.service || return
  install_unit "$target" || return
  mkdir -p -- "$units/$target.d" || return
  {
    printf '[Unit]\n'
    if ((${worker_cache_gib:-0})); then
      printf 'Wants=bazel-execution-worker-cache.service\n'
    fi
    for ((worker=1; worker<=worker_count; worker++)); do
      printf 'Wants=bazel-execution-worker@%s.service\n' "$worker"
    done
  } > "$units/$target.d/worker-count.conf" || return
  systemctl --user daemon-reload || return
  systemctl --user enable --now "$target" || return
  printf 'Started %s worker service(s). Check them with systemctl --user status "%s".\n' "$worker_count" "$target"
}
