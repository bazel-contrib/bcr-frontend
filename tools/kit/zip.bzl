"""Package the deployment kit without depending on Bazel runfiles at runtime."""

_SETUP_FILES = {
    "bin/run-service": "bin/run-service",
    "setup-common.sh": "setup-common.sh",
}

_BACKEND_FILES = {
    "//cmd/bazel_backend:bazel_backend_with_ui": "bin/bazel_backend",
    "//cmd/bazel_frontend": "bin/bazel_frontend",
    "//tools/invocation-iroh": "bin/invocation-iroh",
    "//tools/remote-execution-worker:remote-execution-gateway": "bin/remote-execution-gateway",
    "README.md": "README.md",
    "etc/tokens/README.md": "etc/tokens/README.md",
    "setup-backend": "setup-backend",
}

def kit_zip(name, os, files):
    _zip(name, "bazel-kit-%s.zip" % name, os, _SETUP_FILES | _BACKEND_FILES | files)

def worker_payload_zip(name, files):
    _zip(name, "bazel-kit-linux-workers.zip", "linux", _SETUP_FILES | files)

def _zip(name, output, os, files):
    native.genrule(
        name = name,
        srcs = files.keys(),
        outs = [output],
        cmd = "$(location @bazel_tools//tools/zip:zipper) cC $@ " + " ".join([
            "'%s=$(location %s)'" % (path, label)
            for label, path in files.items()
        ]),
        tags = ["manual"],
        target_compatible_with = ["@platforms//os:" + os],
        tools = ["@bazel_tools//tools/zip:zipper"],
        visibility = ["//visibility:public"],
    )
