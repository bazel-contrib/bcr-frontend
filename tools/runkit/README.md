# Bazel deployment kit

Both kits bundle the Bazel backend with an embedded Tools UI, the Bazel
Frontend agent, the Iroh viewer and gateway, and a native execution worker.
The Linux kit uses systemd and Bubblewrap. The macOS kit uses LaunchDaemons
that run as the setup user, and Seatbelt for Darwin actions.

## Build a kit

Use the repository's Bazel version through Bazelisk. Build on a machine or VM
with the same OS and architecture as the destination.

| Destination | Build on | Command |
| --- | --- | --- |
| Linux x86-64 | Linux x86-64 | `bazel build //tools/runkit:systemd` |
| Linux ARM64 | AArch64 Linux or an ARM64 Linux VM | `bazel build //tools/runkit:systemd` |
| macOS (Apple silicon or Intel) | macOS of the same architecture, with Xcode Command Line Tools | `bazel build //tools/runkit:launchd` |

Both kits embed the Tools UI with dummy registry data in the backend executable.
The build can run without initializing the registry submodule.

The output is `bazel-bin/tools/runkit/bazel-kit-systemd.zip` or
`bazel-bin/tools/runkit/bazel-kit-launchd.zip`. The architecture follows the build
host, so include it in the filename if publishing multiple Linux or macOS ZIPs.
Use a build environment with a compatible system C library for the Linux VM.

## Set up the backend

You need an unprivileged service account, Bash, OpenSSL, curl, jq, Caddy 2.8 or later,
and an Iroh relay URL if you plan to use Iroh worker tickets. On macOS, run setup as the (non-root) user the
services should run as, with sudo access for installing LaunchDaemons. On Linux, use a systemd user session.
Choose a shared DNS name for the Tools UI and HTTP APIs, plus four names for
the gRPC endpoints. The defaults prefix the shared name with `bes-backend.`,
`remote-cache.`, `remote-executor.`, and `agent.`.

```sh
unzip bazel-kit-systemd.zip  # use bazel-kit-launchd.zip on macOS
cd tools/runkit
./setup-backend
```

Setup prompts for hostnames, loopback ports, database and cache directories,
the Iroh relay, the execution instance and pool names, and the worker
architecture. The macOS kit also asks for the pool's Xcode build ID. It creates distinct
private tokens under `etc/tokens/`, emits `etc/Caddyfile` and
`etc/client.bazelrc`, and offers to install and start the services. Starting
the services also creates an OS-specific pool and instance in SQLite and
publishes its ticket under `etc/tickets/` when Iroh is configured. Admins can
retrieve it in **Remote Execution → Manage pools and instances** by selecting
the pool and clicking **Get Iroh pool ticket**. Choose
`none` at the relay prompt for HTTPS enrollment. Setup then writes one shared
pool key to `etc/tokens/worker-enrollment-POOL` and starts the backend without
an Iroh gateway. Rerunning setup preserves the
existing tokens, gateway identity, and database unless you choose new paths.

The Caddyfile uses HTTPS on port 443. The shared site hostname forwards the UI,
browser worker assets, and HTTP APIs to the backend's HTTP listener, which
defaults to port 1974. The separate gRPC hostnames proxy to loopback over h2c.
Point the configured names at your reverse proxy, then use the generated
Caddyfile as Caddy's configuration or merge its site blocks into an existing
configuration. Run `caddy validate --config etc/Caddyfile --adapter caddyfile`
before reloading your Caddy service. Use DNS-only records for direct public certificate issuance
on 443, or configure Caddy with your certificate and issuance method.
Protect the Caddyfile and client bazelrc as credentials. The generated Caddy configuration uses separate bearer tokens for standalone
BES and cache gRPC. On the shared hostname, sign in to the Tools UI as
`bazel` with the password in `etc/tokens/site-password`. This also protects
build event views and cache status. Remote Execution and Bazel Frontend APIs
keep their own bearer authentication. Invocation attachment upload clients
use the `etc/tokens/invocation-upload` bearer token, including clients on loopback.

Open `https://<site-hostname>/tools`. Build Events, Remote Cache, Remote Execution,
and Bazel Frontend use that origin by default. In **Tools → Settings**, update
any endpoint saved from an older deployment to the shared hostname, then enter
the credentials for the tools you use. The execution viewer and admin tokens
are `etc/tokens/execution-viewer` and `etc/tokens/execution-admin`. Use the agent
gRPC hostname with `bin/bazel_frontend` and the corresponding agent token.
`bin/invocation-iroh --help` describes issuing Iroh viewer tickets.

To build on a client, transfer the private `etc/client.bazelrc` to that client.

```sh
bazel --bazelrc=/path/to/client.bazelrc build --config=kit-bes --config=kit-exec //path:target
```

Use `--config=kit-cache` in place of `--config=kit-exec` for standalone
caching. The execution endpoint serves its own cache.

## Configure and run workers

From the extracted `tools/runkit/` directory, run `./config.sh` to create
`etc/workers.conf`. Setup prompts for transport, enrollment credentials,
persistent identity storage, the number of worker slots, and cache settings.
It saves the credential separately from the configuration. Keep the files
under `etc/` private. `setup-workers.sh` is also accepted as the configuration
command.

Run the configured workers and cache in the foreground to see their logs
on the console.

```sh
./run.sh
```

Ctrl-C or SIGTERM drains accepted work before stopping the workers and cache.
For service management, use the same saved configuration.

```sh
./svc.sh install
./svc.sh start
./svc.sh status
./svc.sh stop
```

`install` registers startup at boot. `restart` drains and restarts the group.
`uninstall` stops and removes the service definitions while retaining
configuration, identities, and cache data. Stop the service or foreground
run before reconfiguring. Use `./svc.sh start` to apply the new configuration
to installed services.

## Enroll workers over HTTPS

In **Remote Execution → Manage pools and instances**, load settings, select a
saved native pool, and use **Get enrollment key**. Save that key in a private
file and use the same file on every worker host. An HTTPS-only backend setup
also saves the pool's key locally. In `config.sh`, select **https** and
enter the scheduler HTTP origin, pool ID, and key file.

For a single worker, use the native binary directly.

```sh
bin/remote-execution-worker --scheduler=https://bazel.example.com --pool=linux \
  --enrollment-key-file=/path/to/pool.key \
  --credentials-file=/path/to/worker-01.json
```

Each worker process needs its own credentials file. The worker creates it
with mode 0600 on enrollment and reuses it on restart. Rotate the shared key
in the pool settings to block new enrollments with the old key. To disconnect
an enrolled worker, add its `http-…` ID to the pool's revoked IDs.

## Set up Darwin workers

Install full Xcode, complete its first-launch setup, and run the installer
as the user the workers should run as. It checks the selected Xcode and the
Seatbelt sandbox during configuration. `svc.sh` uses sudo to manage the
LaunchDaemons. Each worker repeats the sandbox check at startup. Setup uses
the local backend pool ticket by default if that kit created a pool. For a
separate worker Mac, copy the pool ticket and the kit for its architecture.

```sh
./svc.sh status
tail -f var/log/worker-1.log
```

Current LaunchDaemons finish accepted actions before `svc.sh stop` unloads
them. It waits up to 65 minutes for each worker to drain. When upgrading older
LaunchAgents or LaunchDaemons, wait for their actions to finish before
stopping the service. Persistent identities are under `var/workers/` by default.
A Darwin worker registers `OSFamily=Darwin`,
`Arch`, and `XcodeBuild` from the selected toolchain. Keep Darwin actions in a
pool and REAPI instance for the configured architecture and Xcode build ID.
The generated `kit-exec` bazelrc config uses those properties as defaults.
Seatbelt workers are intended for trusted builds on a dedicated account.
Cleanup terminates the action process group on cancellation or exit.
Avoid build tools that daemonize or spawn processes into a separate session.

## Set up Linux workers

Use Linux with systemd, Bubblewrap, `prlimit`, and unprivileged user
namespaces available to the worker account. Install action-specific tools on
the worker as needed. On a separate VM, copy the appropriate Linux kit and
only the pool ticket. Use a Linux pool matching the worker's architecture.

```sh
./svc.sh status
journalctl --user -u 'bazel-execution-worker@*.service'
```

## Shared worker input cache

On Linux and macOS, both foreground and service modes start a single
`bazel_worker_cache` process for the host's native worker slots. The default
disk budget is 10 GiB.
Choose a different budget and dedicated persistent directory at setup, or
enter `0` to disable the cache. The default directory is `var/worker-cas/`
inside the kit. Keep the cache and kit on storage private to the service user,
outside any directories exposed to actions by the runner.

Workers reach the cache over a private Unix socket. Cache misses fetch through
the worker's current HTTPS or Iroh lease. The service verifies each blob before
publishing it, shares concurrent fills, and evicts least-recently-used data as
the budget fills. Entries survive restarts and are scoped to the scheduler,
pool when known, and REAPI instance. Workers stage independent copies from the
store, using copy-on-write clones on Linux filesystems that support them. If
the cache cannot supply a blob, the worker fetches it directly using its lease.
Output uploads still go to the scheduler. No backend configuration is required.

The invocation's **Execution** view includes input bytes served from the
cache. On Linux, use
`journalctl --user -u bazel-execution-worker-cache.service` for service logs.
On macOS, use `sudo launchctl print system/org.bazel-contrib.kit.worker-cache`
and `var/log/worker-cache.log`.

On Linux, enable lingering for the service user with
`sudo loginctl enable-linger YOUR_USER` to bring enabled units up at boot
without a login session. Backend logs are available from
`journalctl --user -u bazel-backend.service`. On macOS, the LaunchDaemons start
at boot, keep running after logout, and write logs to `var/log/` in the
extracted kit. Setup removes LaunchAgents installed by earlier kits. Keep the
kit outside folders protected by macOS privacy controls, such as Desktop,
Documents and Downloads, since daemons cannot be granted access to them
interactively.
