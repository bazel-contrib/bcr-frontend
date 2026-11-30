#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/setup-common.sh"

require_user
[[ $(uname -s) = Linux ]] || die "Native workers require Linux and Bubblewrap."
for dependency in systemctl bwrap nproc; do need "$dependency"; done
runner_path=$(command -v bwrap)
[[ $runner_path = /* && -x $runner_path ]] || die "Bubblewrap must be an executable on PATH."
[[ -x /usr/bin/prlimit ]] || die "Install prlimit at /usr/bin/prlimit."

local_ticket=
if [[ -f "$kit/etc/backend.conf" ]]; then
  source "$kit/etc/backend.conf"
  local_ticket="$kit/etc/tickets/pool-$pool.ticket"
fi
if [[ -f "$kit/etc/workers.conf" ]]; then source "$kit/etc/workers.conf"; fi
prompt "Iroh pool ticket file" "${ticket_source:-${local_ticket:-$kit/etc/pool.ticket}}"
ticket_source=$answer
absolute_path "$ticket_source"
[[ -f $ticket_source && -s $ticket_source && -r $ticket_source ]] || die "The pool ticket must be a readable, nonempty file."
prompt "Persistent worker identity directory" "${identity_dir:-$kit/var/workers}"
identity_dir=$answer
absolute_path "$identity_dir"
cpus=$(nproc)
suggested=$((cpus > 2 ? cpus - 2 : 1))
prompt "Number of workers" "${worker_count:-$suggested}"
[[ $answer =~ ^[0-9]{1,4}$ ]] && ((10#$answer >= 1 && 10#$answer <= 1024)) ||
  die "Choose between 1 and 1024 workers."
worker_count=$((10#$answer))

systemctl --user show-environment >/dev/null
private_directory "$identity_dir"
ticket_file="$kit/etc/worker.ticket"
target=bazel-execution-workers.target

# Stop current instances before changing the target so reducing the count drains
# the old instances and only the selected ones restart.
if systemctl --user is-active --quiet "$target"; then systemctl --user stop "$target"; fi
temporary=$(mktemp "$kit/etc/.worker-ticket.XXXXXXXX")
cat -- "$ticket_source" > "$temporary"
mv -- "$temporary" "$ticket_file"

config=$(mktemp "$kit/etc/.workers.XXXXXXXX")
for key in ticket_source ticket_file identity_dir worker_count runner_path; do
  printf '%s=%q\n' "$key" "${!key}"
done > "$config"
mv -- "$config" "$kit/etc/workers.conf"

install_unit bazel-execution-worker@.service
install_unit "$target"
mkdir -p -- "$units/$target.d"
{
  printf '[Unit]\n'
  for ((worker=1; worker<=worker_count; worker++)); do
    printf 'Wants=bazel-execution-worker@%s.service\n' "$worker"
  done
} > "$units/$target.d/worker-count.conf"
systemctl --user daemon-reload
systemctl --user enable --now "$target"
printf 'Started %s worker service(s). Check them with systemctl --user status "%s".\n' "$worker_count" "$target"
