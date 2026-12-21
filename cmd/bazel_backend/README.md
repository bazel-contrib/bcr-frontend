# Bazel backend

For a persistent deployment with service definitions, credentials, and Caddy
configuration, see the [deployment kit](../../tools/runkit/README.md).

## Run the embedded Tools UI

From the repository root:

```sh
bazel build //cmd/bazel_backend:bazel_backend_with_ui
./bazel-bin/cmd/bazel_backend/bazel_backend_with_ui_/bazel_backend_with_ui \
  --bes_backend_grpc_listen=127.0.0.1:1973 \
  --http_listen=127.0.0.1:1974 \
  --bes_backend_sqlite=invocations.sqlite
```

Open Build Events at `http://127.0.0.1:1974/tools/invocations`. The UI defaults
to its own origin for the Tools APIs. Click **Connect** and select an invocation
from **Runs**. The timeline replays recorded events and continues to receive
live events. Select a mark in **Build frontier** to inspect an event.

For HTTPS, reverse proxy the UI, its assets, and all HTTP API paths from one
hostname to `--http_listen`. For example, with Caddy:

```caddyfile
bazel.example.com {
    reverse_proxy 127.0.0.1:1974
}
```

Add `--http_allow_origin=https://bazel.example.com` when serving the UI at
that public origin. Repeat the flag for each additional viewer origin. Each
value must match the URL's scheme, host, and port. The plain
`//cmd/bazel_backend` target builds the API-only executable.

The viewer opens a run at `/tools/invocation/<id>`. Reloading replays that run
with the backend remembered in the current tab. A shared link can be opened
with a backend URL or Iroh ticket supplied by the reader.

Publish a build to the backend.

```sh
bazel build //cmd/bazel_backend \
  --bes_backend=grpc://localhost:1973 \
  --bes_results_url=http://127.0.0.1:1974/tools/invocation/ \
  --bes_upload_mode=wait_for_upload_complete
```

To connect before a build starts, generate a UUID, open
`/tools/invocation/<uuid>`, and click **Connect**. Pass that same UUID to Bazel
using `--invocation_id=<uuid>`.

Drop a binary file produced by `--build_event_binary_file=<path>` into the
upload area or choose **Upload file**. Open it again from **Uploads** while
the page is open.

## Invocation Groups

Publish builds with a shared group name.

```sh
bazel build //cmd/bazel_backend \
  --bes_backend=grpc://localhost:1973 \
  --bes_results_url=http://127.0.0.1:1974/tools/invocations/release/ \
  --build_metadata=igroup=release
```

Open `/tools/invocations/release` and connect to the backend. Leave the group
name blank to browse existing groups and individual runs. **Current** follows
the newest active invocation through completion when newer builds arrive. The sidebar link reads **Last**
when the displayed run has finished. The **Runs** table shows the outcome, ID,
command and targets, and recorded start or finish time. Select a row to replay
it. Open **Runs** again to resume auto-follow after selecting a run.
Bazel appends the invocation ID to the results URL. Use a trailing slash
and match the group in the URL to the group in `--build_metadata`. The
resulting `/tools/invocations/<group>/<id>` link opens that run directly.

Metrics and Tests share a rolling window based on when the server first
received each invocation. The viewer defaults to 30 days.

- **Metrics** shows invocation counts and outcomes, success rate, and
  average, median, and 95th-percentile duration for completed builds with timing.
  It also shows action cache hits, misses, errors, and hit rate across observed
  lookups. The rate is total hits divided by total hits plus misses.
  Bazel-reported remote cache hits are available as a separate count.
- **Tests** shows failed or timed-out results and groups Bazel's explicit
  `FLAKY` results by target. Each invocation contributes its latest summary
  per target and configuration. Detailed cache and test aggregates use SQLite.

The first valid `igroup` value sets membership. Group names are case sensitive
and use up to 128 ASCII letters, digits, dots, underscores, or hyphens, starting
with a letter or digit. Membership is a client-supplied label for analytics.

## APIs and storage

The BES gRPC port also serves `InvocationService` with `ListInvocationGroups`,
`GetInvocationGroupMetrics`, `ListInvocations`, `GetInvocation`, and `WatchInvocation`. Pass
`invocation_group` to `ListInvocations` to filter by group. Watch requests
replay events after `after_cursor`, then follow new events until cancellation.
The cursor identifies a position in the selected backend. BES sequence numbers
belong to individual component streams.

The browser uses these HTTP endpoints.

- `GET /api/invocations` returns protobuf JSON invocation summaries.
- `GET /api/invocation-groups` lists group names. Use `?group=release` on
  `GET /api/invocations` to list one group's builds.
- `GET /api/invocation-groups/{name}/metrics` returns group aggregates.
- `GET /api/invocations/{id}` returns one protobuf JSON summary.
- `GET /api/invocations/{id}/events` returns an SSE subscription.

SSE `bep` events contain base64-encoded binary Bazel BuildEvent messages, decoded
by the existing generated Closure protobuf class. SSE `update` events advance
the cursor for transport and lifecycle events. The browser automatically resumes
using `Last-Event-ID`. A new connection can supply `?after=<cursor>`. Starting
at zero replays the stored arrival order. Replay and live events use
the same append lock and cursor, so subscribers cannot miss the transition.

A `bep-time` event precedes each `bep` event. It carries the cursor, original
receipt time, and server send time in milliseconds since the Unix epoch. The
viewer uses the receipt time to preserve frontier waits across reloads.

### Storage design

BuildBuddy uses an invocation database for metadata and writes chunked protobuf
events to blob storage. Its target tracker persists test statuses, and its
analytics path can flush completed invocation statistics to ClickHouse.
[BuildBuddy event handler](https://raw.githubusercontent.com/buildbuddy-io/buildbuddy/master/server/build_event_protocol/build_event_handler/build_event_handler.go)
[BuildBuddy target tracker](https://raw.githubusercontent.com/buildbuddy-io/buildbuddy/master/server/build_event_protocol/target_tracker/target_tracker.go)

NativeLink puts versioned BES request protobufs in a configurable store under keys
derived from event kind, build ID, invocation ID, and sequence. It acknowledges
after persistence. Its v1.7.6 release pipelines these writes while preserving
acknowledgement order.
[NativeLink BES server](https://raw.githubusercontent.com/TraceMachina/nativelink/main/nativelink-service/src/bep_server.rs)
[NativeLink v1.7.6](https://github.com/TraceMachina/nativelink/releases/tag/v1.7.6)

The [Storage interface](../../pkg/invocation/storage.go) provides these operations.

- `Append` commits the event and its projections before acknowledging ingestion.
  The identity is the request kind, invocation ID, build ID, component, and
  sequence number. Identical retries are no-ops and conflicting retries fail.
- `Get` and `List` read invocation summaries independently of event replay.
- `ListByGroup` and `ListGroups` read group membership and names.
- `GroupMetrics` aggregates recorded data for one group.
- `Replay` reads a bounded page for one invocation, ordered by arrival cursor.
  The service coordinates live wakeups with committed appends.
- `Close` releases the backend.

SQLite is the default at `invocations.sqlite`. It uses WAL mode with full
synchronous commits and one BES service per database. Indexed point lookups and
replay require no startup scan. Existing journals can be reopened with
`--bes_backend_journal=invocations.journal`. Each backend has its own cursor history.

### Local analytics

`invocations` holds repository, branch, commit, command, state, exit code,
duration, and the group name referenced by `invocation_group`. Join group members
to facts through `invocation_id`. `test_attempts` preserves configuration, run,
shard, retry number, status, cache flags, and duration. `test_summaries` holds
Bazel's overall status per label and configuration. `build_metrics` includes CPU and wall time,
analysis and execution time, actions executed, and Bazel's critical-path
duration when supplied. Each fact points back to the source event cursor.

Open the database read-only for ad hoc queries.

```sh
sqlite3 -readonly invocations.sqlite
```

```sql
SELECT date(created_us / 1000000, 'unixepoch') AS day,
       count(*) AS finished_builds, avg(duration_ms) AS mean_duration_ms
FROM invocations
WHERE repo = :repo AND duration_ms IS NOT NULL
GROUP BY day ORDER BY day;

SELECT t.label, t.configuration,
       count(DISTINCT t.invocation_id) AS flaky_invocations
FROM test_summaries t JOIN invocations i ON i.id = t.invocation_id
WHERE i.repo = :repo AND t.status = 2
GROUP BY t.label, t.configuration
ORDER BY flaky_invocations DESC;

SELECT i.id, i.commit_sha, m.wall_ms, m.analysis_ms, m.execution_ms,
       m.critical_path_ms, m.actions_executed
FROM invocations i JOIN build_metrics m ON m.invocation_id = i.id
WHERE i.repo = :repo AND i.created_us >= :since_us
ORDER BY i.created_us DESC;
```

The flake query counts Bazel's explicit `FLAKY` status. The attempts table also
supports analysis of failures followed by passes within the same invocation,
configuration, run, and shard. A profile or dependency graph is required for
action-by-action critical-path analysis. Raw BEP replay preserves any profile
references published in `BuildToolLogs`, and the viewer currently leaves
profile retrieval and parsing to clients.

For a later hosted backend, keep the same ingest and replay contract and add a
separate typed analytics reader when callers need it. Candidate queries are
invocation trends by repository and time window, test history by repository and
label, and build metrics by invocation. The raw stream provides the input for
backfilling new projections.

## Current limits

This is a loopback POC with an explicit allowed frontend origin. Authentication
and tenant filtering are pending. Raw event payloads are retained, including
their client-supplied metadata. Summaries populate command, tool version,
workspace, timestamps, result, user, host, and selected source-control metadata.

The legacy journal reconstructs its in-memory event index at startup.
Journal-to-SQLite migration is pending. Completion means all observed
tool streams have terminal markers and contiguous sequence numbers. Stored runs
remain available across restarts when the same database or journal is used.

An invocation with an ended attempt and missing tool events is marked incomplete.
An abandoned publisher has five minutes to reconnect before its invocation is
marked incomplete. Configure the grace period with `--bes_backend_incomplete_after` such as
`--bes_backend_incomplete_after=10m`. A live publishing connection protects a quiet build.
Late events can still restore completeness when all terminal sequences arrive.

The invocation list returns 100 runs by default, newest first. Follow
the response's `nextPageToken` with `page_token` to request the next page, or
choose **Load older runs** in the viewer. The API accepts `page_size` up to
200 and `window_days` from 1 to 90 for group metrics.

### Archive old build events

Configure a dedicated private REAPI CAS instance with durable storage and eviction
disabled. This example uses the file-backed cache in the same process:

```sh
bazel_backend --bes_backend_sqlite=invocations.sqlite \
  --remote_cache_grpc_listen=127.0.0.1:1975 --remote_cache_dir=/var/lib/bcr/archive-cache \
  --remote_cache_archive_url=grpc://127.0.0.1:1975 --remote_cache_archive_instance=build-events \
  --remote_cache_archive_after=720h
```

To use a separate CAS server, set `--remote_cache_archive_url` to its `grpc://` or
`grpcs://` address and omit the local cache listener and directory. Bazel can
continue using its normal build cache. Back up both SQLite and the archive
instance. Replay depends on the archived blobs after the local copy is cleared,
so keep the same cache instance or migrate the blobs before changing it.

The service archives completed invocations after their last event reaches the
configured age. It writes gzip-compressed chunks via ByteStream, reads them
back to verify the digest, and then clears the SQLite payloads in a transaction.
The database retains summaries, metrics, test facts, original cursors, and
event deduplication keys. Replay reads archived chunks transparently. SQLite
reuses the freed pages for future writes. To stop offloading new events while
keeping archived replay available, omit `--remote_cache_archive_after` and retain the
cache address and instance flags.

The browser coalesces timeline redraws in 250 ms batches and preserves the event
filters and selection as events arrive. Disconnect displays any pending events
before freezing the timeline for inspection.

### Instrumented remote cache

Use the same process for BES, the invocation API, and the cache frontend so the
API can read both Bazel's remote hit count and the observed cache traffic.

```sh
bazel run //cmd/bazel_backend -- \
  --bes_backend_sqlite=invocations.sqlite \
  --remote_cache_grpc_listen=localhost:1975 \
  --remote_cache_dir=./remote-cache \
  --remote_cache_max_bytes=10737418240
```

To proxy an existing Bazel gRPC cache, omit `--remote_cache_max_bytes` and replace `--remote_cache_dir` with
`--remote_cache_backend=grpcs://cache.example.com:443`. The proxy forwards Bazel's
request metadata and instance namespace. Custom headers are forwarded to TLS
upstreams. Use the plaintext frontend on a trusted listener. The existing BES
service and cache frontend share a local trust boundary.

Point Bazel at both listeners.

```sh
bazel build //path:target \
  --bes_backend=grpc://localhost:1973 \
  --remote_cache=grpc://localhost:1975
```

The invocation detail API returns `bazelRemoteCacheHits` when BEP reports a
runner breakdown and `remoteCache` when the proxy observes requests carrying
the matching REAPI tool invocation ID. SQLite retains both across restarts.
Open **Tools → Remote Cache** and connect to the server's HTTP address
(`--http_listen`, normally `http://localhost:1974`). The dashboard polls
`GET /api/remote-cache/status`, which uses the same allowed frontend origins
as the invocation API. It reports gRPC connections, active transfers, CAS
payload bytes, and action-cache lookups across all clients since process
startup. Choose an REAPI instance to filter traffic, active transfers, and
action-cache hit rate. The instance list reflects requests observed since
startup. Connection counts and disk budget remain shared across instances.
A bounded file cache also reports disk budget usage and LRU
evictions. The rate chart covers the most recent two minutes sampled by the
browser. When a process serves both a standalone cache and a dedicated
execution cache, this endpoint reports the standalone cache.

The cache counts observed RPC attempts, including client retries. Use
`ac_lookup` hits and misses for the lookup hit rate. CAS presence and download
counts are independent. Transfer sizes are observed cache blob payload bytes.

The file backend uses separate AC and CAS namespaces per instance, validates
SHA-256 uploads, and publishes completed writes atomically. It supports
uncompressed transfers and discards interrupted uploads so clients can retry
from offset zero.

Set `--remote_cache_max_bytes` to bound stored files and in-flight uploads across both
namespaces and all instance names. File sizes are rounded up to the filesystem
block size. When an upload would exceed the budget, the cache removes the
least recently used entries until projected usage is at or below 90%, where
possible. Open downloads are pinned until they complete. Recency survives
restarts. An action result whose output blobs were evicted is a cache miss.
Use a dedicated directory for this cache. The default budget of zero leaves
eviction disabled. Keep build-event archives on a separate, non-evicting cache
directory and listener.

## Remote execution

Start the scheduler with private, distinct Bazel client, viewer, and admin
credentials. Pool settings and worker registration history live in SQLite.

```sh
umask 077
for role in client viewer admin; do
  openssl rand -hex 32 > "$role-token"
done
bazel build //cmd/bazel_backend:bazel_backend_with_ui //tools/remote-execution-worker/...
./bazel-bin/cmd/bazel_backend/bazel_backend_with_ui_/bazel_backend_with_ui \
  --remote_execution_client_token_file=client-token --remote_execution_viewer_token_file=viewer-token \
  --remote_execution_admin_token_file=admin-token --remote_execution_sqlite=execution.sqlite \
  --remote_execution_grpc_listen=127.0.0.1:1971 \
  --remote_cache_grpc_listen=127.0.0.1:1972 --remote_cache_dir=cache \
  --bes_backend_grpc_listen=127.0.0.1:1973 --http_listen=127.0.0.1:1974 \
  --remote_execution_http_listen=127.0.0.1:2976
```

### Enroll native workers over HTTPS

Save a native pool in **Tools → Remote Execution → Manage pools and instances**,
then select **Get enrollment key**. Copy the key into a private file on each
worker host. The same key can enroll multiple workers.

```sh
remote-execution-worker --scheduler=https://scheduler.example.com --pool=linux \
  --enrollment-key-file=pool.key --credentials-file=worker-01.json
```

Each worker uses a separate private credentials file. It creates the file on
first enrollment and reuses it on restart. Use **Rotate key** to replace the
shared key for future enrollments. To revoke an existing worker, add its
`http-…` ID to the pool's revoked worker IDs. A pool can support both HTTPS
enrollment and Iroh tickets.

### Create a pool and issue an Iroh ticket

Set `IROH_RELAY` to your relay URL. In another terminal, generate a pool
credential and start the gateway. Repeat `--pool-token=POOL_ID=PATH` for
each pool the gateway serves.

```sh
umask 077
openssl rand -hex 32 > linux-enrollment-token
bazel-bin/tools/remote-execution-worker/remote-execution-gateway \
  --backend=127.0.0.1:2976 --relay="$IROH_RELAY" --key-file=gateway.key \
  --ticket-dir=tickets --pool-token=linux=linux-enrollment-token
```

Open `http://127.0.0.1:1974/tools/remote-execution/manage`. In **Tools →
Settings**, set the admin token for the scheduler's HTTP origin. Create the
REAPI instance `builds`, then create pool `linux` and select that instance.
Give the pool platform property `OSFamily=Linux` and the gateway ID from
`tickets/gateway.id`.

Select the saved pool in **Manage pools and instances**, then click **Get Iroh
pool ticket** and **Copy Iroh pool ticket**. The gateway publishes the ticket
to the scheduler after it starts and the pool is configured with its public
ID. Upgrade both the scheduler and gateway to use UI retrieval. You can
also distribute the private file `tickets/pool-linux.ticket`. The same
ticket can enroll multiple workers and has no automatic expiration. Give each worker a
separate persistent identity file and an optional human-readable name. A worker
reuses its identity when it restarts with the same key. Use **Manage pools and instances** to
revoke a registered worker by its `iroh-…` ID. To replace the shared ticket,
rotate the enrollment token, restart the gateway, and distribute the new ticket.

```sh
bazel-bin/tools/remote-execution-worker/remote-execution-worker \
  --ticket-file=tickets/pool-linux.ticket --identity-file=worker-01.key \
  --name=worker-01
```

Workers require Linux x86-64, Bubblewrap, and `prlimit`. Each worker runs one
action at a time with a private network and process namespace, an isolated
output workspace, and read-only system tool directories. Put platform-specific
tools in the worker image or supply them as action inputs. Terminate TLS at a
proxy for non-loopback HTTP or gRPC clients and keep the plaintext listeners
private.

### Run and observe a build

Direct Bazel at the gRPC listener and match the pool's instance and platform.

```sh
EXECUTION_CLIENT_TOKEN="$(cat client-token)"
bazel build //path:target \
  --remote_executor=grpc://127.0.0.1:1971 --remote_cache=grpc://127.0.0.1:1971 \
  --remote_instance_name=builds \
  --remote_header="authorization=Bearer $EXECUTION_CLIENT_TOKEN" \
  --remote_default_exec_properties=OSFamily=Linux \
  --spawn_strategy=remote --remote_local_fallback=false
```

In the UI, enter the scheduler's HTTP origin and viewer token. **Pools** lists
capacity, **Pool** shows the queue and its workers, and **Worker** shows
assignment history. **Scheduler** shows health, work in flight, and recent
activity. **Instances** lists the configured REAPI namespaces, their pools,
and queue totals on the connected scheduler. Existing pool settings are
migrated to instance records in place. A graceful stop shows the worker going offline as soon as it drains.
If the worker disappears, its heartbeat lease expires after 30 seconds.
When the last `Execute` or `WaitExecution` stream disconnects, the scheduler
stops assigning new leases for that action. The client has 30 seconds to
resume with `WaitExecution`. After that, the scheduler marks unfinished
actions cancelled and revokes their worker leases.

The embedded UI and all Tools HTTP APIs share `--http_listen` (1974 here).
The Iroh worker gateway requires the dedicated worker-only listener
`--remote_execution_http_listen` (2976 here). The flag
`--remote_execution_grpc_listen` serves authenticated execution and its cache. Its storage defaults to the SQLite path plus `.cache`. Set
`--remote_execution_cache_dir` to keep using an existing execution cache.
Cache-only clients continue to use `--remote_cache_grpc_listen` and its
own storage. If the dedicated execution listener is omitted, execution
and the cache use the existing authenticated shared-listener configuration.
Use `GET /api/remote-execution/readyz` on the HTTP listener for readiness
monitoring. It returns 204 when ready and 503 when unavailable. Viewer-authenticated
`GET /api/remote-execution/status` includes details.

To view over Iroh, build and start the companion and paste
its read-only ticket into the scheduler field.

```sh
bazel build //tools/invocation-iroh
bazel-bin/tools/invocation-iroh/invocation-iroh \
  --backend-port=1974 --relay="$IROH_RELAY" --key-file=viewer.key \
  --execution-viewer-token-file=viewer-token
```

Existing deployments can continue using `--remote_execution_config=execution.json`
with preconfigured workers over HTTP or per-worker tickets from
`--worker-token=WORKER_ID=PATH`. Pools defined in that file are managed there.

## Proxy another backend

Enable forwarding independently for each service. This example keeps the
usual local listener ports and forwards to a backend listening on the 907x ports.

```sh
bazel_backend \
  --bes_backend_grpc_listen=127.0.0.1:1973 --bes_backend=grpc://localhost:9073 \
  --remote_cache_grpc_listen=127.0.0.1:1972 --remote_cache_backend=grpc://localhost:9072 \
  --remote_execution_grpc_listen=127.0.0.1:1971 --remote_execution_backend=grpc://localhost:9071 \
  --http_listen=127.0.0.1:1974 --remote_execution_http_backend=http://localhost:9074
```

- **Build Events** forwards lifecycle events and bidirectional publish streams,
  relays upstream acknowledgments, and records events in the proxy's invocation
  store for its own Build Events viewer.
- **Remote Cache** forwards cache RPCs while collecting per-invocation and
  aggregate cache metrics locally. The upstream owns the cache storage.
- **Remote Execution** forwards REAPI execution, operations, capabilities, and
  CAS over gRPC. The optional HTTP backend handles scheduler status, pool
  management, activity streams, and worker requests. The upstream owns the
  scheduler state and checks credentials. The proxy applies its configured
  browser origins to the HTTP endpoints.

Use HTTPS for scheduler HTTP upstreams outside loopback. Caller gRPC
headers travel over TLS or a loopback connection. Bazel request metadata
also travels over plaintext links so cache metrics can be correlated.

## Capture an invocation and its action graph

Build the Bazelisk-based launcher and put it on your path as `bazel`, or call
the built executable directly.

```sh
bazel build //cmd/bazel_frontend
export BCR_INVOKE_BES=grpc://localhost:1973
export BCR_INVOKE_URL=http://localhost:1974
bazel-bin/cmd/bazel_frontend/bazel_frontend_/bazel_frontend invoke build //:gazelle
```

The launcher respects the workspace's Bazel version. An existing
`--bes_backend` in your Bazel configuration can supply the BES endpoint in
place of `BCR_INVOKE_BES`. Use `--build_metadata=igroup=NAME` to put the build
in an invocation group. Open the invocation by its printed UUID to see the
Action Graph. As actions complete, their branches are pruned. On completion the
center dot marks completion. In **Remaining Actions**, dependencies tend
toward the center, and actions can move in two dimensions to make room for
nearby nodes. Click a node to inspect its downstream path. In **Action Timing
Epoch**, the outer ring is time zero. Action segments run
inward as time advances, and their length shows action duration.
Colors identify mnemonics, and arrows connect producers to consumers. Hover
over a segment to see its timing and highlight its dependencies. The longest
chain of measured actions starts at 12 o’clock. Click an action to rotate
its downstream dependency chain onto that spoke and show the incoming and
outgoing edges of every action on the spoke. The left column lists the chain.
Open mnemonic-colored circles mark steps without timing in dependency order.
Click empty space or **Critical path** to restore the default alignment.
Enable **Show edges** to display dependency lines.
Switch between **Remaining Actions**, **Action Timing Epoch**, and
**Action Timing (Spiral)** in the Action Graph. Spiral shows action completions
as mnemonic-colored ticks, with newer ticks nearer the center. Longer ticks
indicate longer actions when duration is available. The hand around the
target makes one rotation per build second.
**Show full graph** restores the analyzed dependencies and observed outcomes.
Use the replay controls above the invocation tabs to play or scrub the build.
In **Terminal**, replay shows the output received by the selected time.
Build event files do not record when progress messages were received. Choose
**Latest** to see the full terminal output for an uploaded file.
When the launcher attaches a command profile or compact execution log, the
invocation gets a **Profile** or **Exec Log** tab with a **Download** button.
Replay clips the profile timeline at the playhead and shows execution log
entries as their recorded completions are reached. Choose **Latest** to see
execution log entries without a reliable completion time.
Scroll or pinch over the timeline to zoom, or use the zoom buttons. Drag the
playhead to seek, or drag the background to pan when zoomed.
Playback runs within the visible time range. The blue dotted circle tracks
the playhead on the Epoch map. In Spiral, the playhead determines the
current time at the inner end of the spiral.
Completion ticks use mnemonic colors. When Bazel omits remote action timestamps,
the timing map uses the compact execution log duration and estimates its
position from the corresponding build event’s arrival.

The capture command accepts positive target patterns, long option values in
`--flag=value` form, and common short options such as `-c opt`. It runs a
separate, target-scoped action query with `--notool_deps`. Use `--tool_deps` to
include tools or `--execution-only` to skip the query altogether. Keep
configuration choices common to both commands and avoid graph-changing
`aquery`-only rc settings. The compact execution log, command profile, and
binary BEP file are also attached. Explicit UUIDs disable Bazel's automatic
retry of builds with lost remote-cache inputs, which can use different UUIDs.

Attachments require a SQLite backend and are limited to 64 MiB each. The
backend uses the configured archive CAS when available, or stores the bytes
in SQLite. Local uploads can use a loopback or SSH-forwarded connection.
Set `BCR_INVOKE_TOKEN` on the backend and launcher to accept authenticated
uploads from other hosts. Serve the HTTP viewer API inside your trusted
network. The attached execution log can include build arguments and action
environment variables.

If upload fails, the build keeps its own exit code and the launcher prints
the local spool path. Retry with `bazel invoke upload UUID` using the same
`BCR_INVOKE_URL` and optional token. Iroh attachment reads require the
updated companion and browser module.

## Control a Bazel Frontend

Bazel Frontend lets an authorized controller run Bazel in a workspace where
you have explicitly started a Bazelisk agent. The agent runs as your local
user, so give the control token only to people you trust to execute code in
that workspace. The backend saves up to 25 command lines and output tails per
command per frontend. Keep credentials out of command arguments and build output.

Build the backend and launcher, then generate independent tokens:

```bash
bazel build //cmd/bazel_backend //cmd/bazel_frontend
umask 077
openssl rand -hex 32 > frontend-agent.token
openssl rand -hex 32 > frontend-control.token
```

Add these options to your existing `bazel_backend` command:

```bash
--bazel_frontend_agent_token_file=/absolute/path/frontend-agent.token
--bazel_frontend_control_token_file=/absolute/path/frontend-control.token
--bazel_frontend_state=/absolute/path/bazel-frontends.json
--bazel_frontend_grpc_listen=127.0.0.1:1975
```

Give the HTTP API the viewer's web origin through `--http_allow_origin`.
Keep the frontend gRPC and HTTP listeners on loopback. With a dedicated
listener, the frontend gRPC service runs on that address and BES keeps its
existing listener. Omitting the flag shares the BES listener.
For a remote agent or browser, forward ports 1975 and 1974 respectively over
SSH, or terminate TLS in a trusted proxy with loopback upstreams. For the
agent, route both `Exchange` and `ReportRun` on
`stack.bazel.frontend.v1.BazelFrontendService` over HTTP/2 and preserve the
`Authorization` header. The controller gRPC API can stay on loopback.

From the workspace you want to control on Linux or macOS:

```bash
BAZEL_FRONTEND_BACKEND=grpc://localhost:1975 \
BAZEL_FRONTEND_AGENT_TOKEN_FILE=/absolute/path/frontend-agent.token \
/absolute/path/to/bazel_frontend frontend
```

The agent connects outbound and reuses a local identity per workspace. When
connecting through a TLS proxy, set `BAZEL_FRONTEND_BACKEND=grpcs://host:443`.
In **Tools settings → Bazel Frontend**, set the
HTTP origin (for example `http://localhost:1974`) and the **control** token.
Open **Tools → Bazel Frontend**, then select the registered workspace.

The browser associates each token with the configured address. Re-enter a token
saved by an earlier version or when changing the address.

The backend stores up to 64 MiB per command output file, with a 2 GiB total limit
for retained command output and query results. History retention removes the
associated files. When registrations reach the limit, the backend retires the
oldest offline registration to make room for a new one.
Separate arguments with whitespace and quote values that contain spaces.
The controller starts one command at a time per workspace.
The agent assigns each command its Bazel invocation ID. It keeps stdout and
stderr separate and reports numbered byte ranges in frames of up to 64 KiB.
The backend stores the output on disk and shows the most recent 16 KiB of
console output in the viewer while the command runs. An invocation link opens Build Events
when the command publishes events to that backend.
The viewer follows newly queued commands, including commands submitted by
other controllers through the authenticated gRPC or HTTP API.

### Forward terminal commands to a registered frontend

The persistent `bazel_frontend frontend` process prints its `BAZEL_FRONTEND_ID` when
it connects. On the client machine, put this launcher on your path as `bazel`
and set the broker endpoint, frontend ID, and **control** credential:

```sh
export BAZEL_FRONTEND_BACKEND=grpc://localhost:1975
export BAZEL_FRONTEND_ID="replace-with-id-printed-by-agent"
export BAZEL_FRONTEND_CONTROL_TOKEN_FILE=/absolute/path/frontend-control.token
bazel build //path:target
```

The gRPC endpoint can be an SSH-forwarded loopback listener or a `grpcs://`
endpoint. A TLS proxy must route the
`stack.bazel.frontend.v1.BazelFrontendService/Run` RPC for terminal clients.

The build uses the persistent frontend's workspace, environment, and Bazel
installation. Stdout and stderr stream separately and the client returns the
Bazel exit code. Ctrl-C or a disconnected client cancels its command. This is
an output stream, so commands run without client stdin or a shared TTY. Unset
`BAZEL_FRONTEND_ID` to run locally again.
Query defaults to `--output=proto` unless the command supplies `--output`.
The backend assembles the binary stdout frames into the Query protobuf. Output
files use local disk space and expire with the retained command history.

The controller gRPC `Run` method starts a command and streams its ID, stdout,
stderr, and final status. A controller can call `CancelCommand` with the
command ID. Disconnecting the observer leaves the command running.
The **Capture build artifacts with invoke** checkbox applies to **Build** and
uses the same invocation capture settings as `bazel_frontend invoke build`.
