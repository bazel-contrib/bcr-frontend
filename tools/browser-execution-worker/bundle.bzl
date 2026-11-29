"""Build the browser worker's static site assets with the Bazel Node toolchain."""

def _browser_worker_assets_impl(ctx):
    output = ctx.actions.declare_directory("browser-worker")
    node = ctx.toolchains["@rules_nodejs//nodejs:toolchain_type"].nodeinfo.node
    args = ctx.actions.args()
    args.add(ctx.file._bundle)
    args.add(output.path)
    args.add(ctx.file._compiler)
    for source in ctx.files.srcs:
        args.add(source)
        args.add(source.short_path[len(ctx.label.package) + 1:])
    for source in ctx.files._sdk:
        args.add(source)
        args.add("node_modules/unkernel/" + source.short_path.split("/", 2)[2])
    args.add(ctx.file._qrcode)
    args.add("qrcode.mjs")
    ctx.actions.run(
        executable = node,
        arguments = [args],
        inputs = ctx.files.srcs + ctx.files._sdk + ctx.files._compiler_files + [
            ctx.file._bundle,
            ctx.file._qrcode,
        ],
        outputs = [output],
        mnemonic = "BrowserWorkerAssets",
    )
    return [DefaultInfo(files = depset([output]))]

browser_worker_assets = rule(
    implementation = _browser_worker_assets_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_bundle": attr.label(default = ":bundle.mjs", allow_single_file = True),
        "_compiler": attr.label(default = "@browser_worker_typescript//:lib/tsc.js", allow_single_file = True),
        "_compiler_files": attr.label(default = "@browser_worker_typescript//:compiler_files"),
        "_qrcode": attr.label(default = "@browser_worker_qrcode//:dist/qrcode.mjs", allow_single_file = True),
        "_sdk": attr.label(default = "@browser_worker_unkernel//:sdk"),
    },
    toolchains = ["@rules_nodejs//nodejs:toolchain_type"],
)
