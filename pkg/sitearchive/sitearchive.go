// Package sitearchive serves a release tarball as a single-page application.
package sitearchive

import (
	"archive/tar"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"path/filepath"
	"strings"
)

// Read loads files from a release tarball.
func Read(archive io.Reader) (map[string][]byte, error) {
	files := make(map[string][]byte)
	tr := tar.NewReader(archive)

	for {
		header, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("failed to read tar header: %w", err)
		}

		// Skip directories
		if header.Typeflag == tar.TypeDir {
			continue
		}

		// Read file content
		content, err := io.ReadAll(tr)
		if err != nil {
			return nil, fmt.Errorf("failed to read file %s from tar: %w", header.Name, err)
		}

		// Store with cleaned path (remove leading ./)
		cleanPath := strings.TrimPrefix(header.Name, "./")
		files[cleanPath] = content
	}

	return files, nil
}

// SPAServer serves files from memory with SPA fallback behavior
type SPAServer struct {
	files     map[string][]byte
	indexHTML []byte
	hasIndex  bool
}

// NewSPAServer creates a new SPA server
func NewSPAServer(files map[string][]byte) *SPAServer {
	indexHTML, hasIndex := files["index.html"]
	return &SPAServer{
		files:     files,
		indexHTML: indexHTML,
		hasIndex:  hasIndex,
	}
}

// ServeHTTP implements http.Handler
func (s *SPAServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Only handle GET requests
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Clean the path
	path := strings.TrimPrefix(r.URL.Path, "/")
	if path == "" {
		path = "index.html"
	}

	// Try to serve the exact file
	if content, ok := s.files[path]; ok {
		s.serveFile(w, r, path, content)
		return
	}

	// Directory-style: try <path>/index.html (so /modules/rules_buf
	// resolves to modules/rules_buf/index.html when present).
	if path != "" {
		dirIndex := strings.TrimSuffix(path, "/") + "/index.html"
		if content, ok := s.files[dirIndex]; ok {
			s.serveFile(w, r, dirIndex, content)
			return
		}
	}

	// SPA fallback: serve index.html for unknown paths
	if s.hasIndex {
		s.serveFile(w, r, "index.html", s.indexHTML)
		return
	}

	// No index.html available
	http.NotFound(w, r)
}

// serveFile serves a file with appropriate headers
func (s *SPAServer) serveFile(w http.ResponseWriter, r *http.Request, path string, content []byte) {
	// Set Content-Type based on file extension
	ext := filepath.Ext(path)
	contentType := mime.TypeByExtension(ext)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)

	// Set caching headers
	// For HTML files, raw protobufs that aren't hashed, and the refresh
	// manifest (always served from a fixed un-hashed path), don't cache.
	// For assets, cache for a long time (they should be content-hashed).
	switch {
	case strings.HasSuffix(path, ".html"), strings.HasSuffix(path, ".pb"), path == "manifest.pb.gz":
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	case strings.HasPrefix(path, "browser-worker/"), path == "invocation_iroh.mjs", path == "bcr_invocation_iroh.js", path == "bcr_invocation_iroh_bg.wasm":
		w.Header().Set("Cache-Control", "no-cache")
	default:
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}

	// Handle HEAD requests
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(content)))
		w.WriteHeader(http.StatusOK)
		return
	}

	// Write the content
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(content); err != nil {
		log.Printf("Error writing response: %v", err)
	}
}
