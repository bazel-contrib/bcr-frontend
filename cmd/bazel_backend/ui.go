package main

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"

	"github.com/bazel-contrib/bcr-frontend/pkg/sitearchive"
)

// The bundled binary assigns this during initialization.
var frontendArchive []byte

func embeddedUI() (http.Handler, error) {
	files, err := sitearchive.Read(bytes.NewReader(frontendArchive))
	if err != nil {
		return nil, fmt.Errorf("read embedded UI: %w", err)
	}
	headEnd := []byte("</head>")
	if !bytes.Contains(files["index.html"], headEnd) {
		return nil, errors.New("embedded UI archive is missing its HTML template")
	}
	files["index.html"] = bytes.Replace(files["index.html"], headEnd,
		[]byte("<meta name=\"bcr-tool-origin\" content=\"same-origin\">\n</head>"), 1)
	return sitearchive.NewSPAServer(files), nil
}
