# Browser Tab Worker

A browser tab joins a Bazel remote execution pool as a single-slot Linux
ARM64 worker. The TypeScript client uses the scheduler's worker and CAS
endpoints. Unkernel runs each action in a fresh guest with one virtual CPU,
256 MiB of guest memory, and no guest network.

## Create and join a pool

1. Set the Remote Execution viewer and admin connections in **Tools settings**.
2. In **Remote Execution → Manage pools and instances**, choose **Create browser
   pool**. The scheduler creates a dedicated Linux ARM64 REAPI instance with the
   same ID as the pool.
3. Open the pool page and either scan its QR code or select **Open join tab**.
   Choose **Join pool** in the new tab. When registration succeeds, the tab
   appears in the pool's worker list.
4. Keep the worker tab open while it contributes capacity. **Leave** drains the
   current action. Closing the tab during execution eventually frees the lease
   for another worker to retry.

An admin can read the reusable enrollment invite. Each tab exchanges it for
a separate pool-scoped credential. Share the invite with people trusted to
read the actions they receive and return their results. The scheduler limits
browser CAS reads to the active action and its declared inputs.

The frontend and scheduler origins in the join link must both be reachable
by the joining device. For a phone, use trusted HTTPS origins for both and
add the frontend origin to the scheduler with `--http_allow_origin`.
Loopback HTTP works in a browser on the same device. Use a browser with
JavaScript Promise Integration support, such as a recent Chromium release.
The join tab runs a guest self-check before requesting work.

The **Browser Tab Worker** tool also accepts a pasted pool invite link. Its status
shows the current action, staged inputs, guest RAM, and local cache usage and
hits. Guest usage is sampled from Linux and measures the guest only.

## Try a build

Use an action with Linux ARM64 executables. The bundled guest contains a
minimal shell and utilities such as `/bin/sh`. Supply compilers and other
tools as action inputs or use a compatible toolchain image during local
development.

```sh
bazel build //:browser_test \
  --remote_executor=grpc://127.0.0.1:1971 \
  --remote_cache=grpc://127.0.0.1:1971 \
  --remote_instance_name=browser-01 \
  --remote_header="authorization=Bearer $EXECUTION_CLIENT_TOKEN" \
  --spawn_strategy=remote --remote_local_fallback=false
```

The worker supports regular-file outputs and defaults to 64 MiB of staged
inputs per action. To allow larger inputs on a device with enough memory,
open **Browser Tab Worker settings** on the join page and enter a higher input limit before
joining. The setting applies to that tab while it is connected. The upload
limit is 32 MiB per action.

The worker caches verified input files in IndexedDB, with a 512 MiB limit
across pools on this site. It scopes entries by scheduler, pool and instance
and fetches action and directory metadata for every lease. Disable **Cache
input files on this device** before joining to skip local storage. Clear the
site's browser data to remove files already cached. Cache hits save downloads,
and their bytes still count toward the per-action staging limit.

## Build and package the frontend

`bazel build //app/bcr:release` includes the worker page, compiled TypeScript,
QR encoder, and pinned Unkernel SDK and Wasm under `browser-worker/`.
`bazel build //tools/browser-execution-worker:site_assets` builds those assets
alone. The main site loads the QR code and worker assets only when needed.

For a standalone guest self-test, run `npm ci`, `npm run build` and
`npm start` from this directory. Open `http://127.0.0.1:8082` and choose
**Run self-test**. To test a local ARM64 toolchain, serve an immutable
[Unkernel-compatible disk image](https://github.com/pithings/unkernel/blob/main/guest/README.md#adding-a-distro)
with the filesystem label `kwroot`.

```sh
BCR_BROWSER_GUEST_IMAGE=/absolute/path/to/arm64.ext4 npm start
```

Choose **Join pool** and dispatch a test action to exercise the custom image.
The standalone self-test uses the SDK’s default image.
