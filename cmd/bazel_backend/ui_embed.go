//go:build bazel_backend_ui

package main

import _ "embed"

//go:embed embedded_ui.tar
var bundledUI []byte

func init() {
	frontendArchive = bundledUI
}
