package remotecache

import (
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	re "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
)

func requestWorkerBlob(handler http.Handler, origin, scope, lease, data string) *httptest.ResponseRecorder {
	sum := sha256.Sum256([]byte(data))
	request := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/v1/%s/session/%s/%x/%d", scope, lease, sum, len(data)), nil)
	request.Header.Set("Authorization", "Bearer test-worker")
	request.Header.Set("X-Bazel-Worker-Origin", origin)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func TestWorkerCacheCoalescesAndPersistsBlobs(t *testing.T) {
	const data = "shared read-only input"
	scope := strings.Repeat("a", 64)
	var reads atomic.Int32
	arrived := make(chan struct{})
	unblock := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sum := sha256.Sum256([]byte(data))
		if !strings.HasPrefix(r.URL.Path, "/api/remote-execution/worker/session/lease") ||
			!strings.HasSuffix(r.URL.Path, fmt.Sprintf("/blobs/%x/%d", sum, len(data))) ||
			r.Header.Get("Authorization") != "Bearer test-worker" {
			t.Errorf("unexpected request to upstream CAS: %s", r.URL.Path)
		}
		if reads.Add(1) == 1 {
			close(arrived)
			<-unblock
		}
		io.WriteString(w, data)
	}))
	defer upstream.Close()
	dir := t.TempDir()
	cache, err := NewWorkerCache(dir, 64<<10)
	if err != nil {
		t.Fatal(err)
	}
	handler := cache.Handler()
	var wait sync.WaitGroup
	responses := make([]*httptest.ResponseRecorder, 8)
	wait.Add(len(responses))
	for i := range responses {
		go func() {
			defer wait.Done()
			responses[i] = requestWorkerBlob(handler, upstream.URL, scope, fmt.Sprintf("lease%d", i), data)
		}()
	}
	<-arrived
	close(unblock)
	wait.Wait()
	var misses int
	for _, response := range responses {
		if response.Code != http.StatusOK {
			t.Fatalf("cache response = %d: %s", response.Code, response.Body)
		}
		if response.Header().Get("X-Bazel-Cache-Hit") == "false" {
			misses++
		}
		stored, err := os.ReadFile(response.Body.String())
		if err != nil || string(stored) != data {
			t.Fatalf("stored file = %q, %v", stored, err)
		}
	}
	if misses != 1 || reads.Load() != 1 {
		t.Fatalf("misses = %d, upstream reads = %d", misses, reads.Load())
	}
	if err := cache.Close(); err != nil {
		t.Fatal(err)
	}

	cache, err = NewWorkerCache(dir, 64<<10)
	if err != nil {
		t.Fatal(err)
	}
	defer cache.Close()
	handler = cache.Handler()
	hit := requestWorkerBlob(handler, upstream.URL, scope, "lease9", data)
	if hit.Code != http.StatusOK || hit.Header().Get("X-Bazel-Cache-Hit") != "true" {
		t.Fatalf("expected a hit after restart, got %d: %s", hit.Code, hit.Body)
	}
	other := requestWorkerBlob(handler, upstream.URL, strings.Repeat("b", 64), "lease10", data)
	if other.Code != http.StatusOK || other.Header().Get("X-Bazel-Cache-Hit") != "false" || reads.Load() != 2 ||
		other.Body.String() == hit.Body.String() {
		t.Fatalf("distinct scopes shared an entry: %d, reads = %d", other.Code, reads.Load())
	}
}

func TestWorkerCacheRejectsBadUpstreamAndHonorsBudget(t *testing.T) {
	const data = "first"
	scope := strings.Repeat("a", 64)
	var reads atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reads.Add(1)
		switch {
		case strings.Contains(r.URL.Path, "/wrong/"):
			io.WriteString(w, "other")
		case strings.Contains(r.URL.Path, "/long/"):
			io.WriteString(w, data+"!")
		case strings.Contains(r.URL.Path, "/short/"):
			io.WriteString(w, "f")
		case strings.Contains(r.URL.Path, "/expired/"):
			http.Error(w, "expired lease", http.StatusForbidden)
		case strings.Contains(r.URL.Path, "/next/"):
			io.WriteString(w, "second")
		default:
			io.WriteString(w, data)
		}
	}))
	defer upstream.Close()
	dir := t.TempDir()
	// Open once to discover the filesystem allocation unit used by the LRU.
	probe, err := NewWorkerCache(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	block := probe.files.budget.block
	probe.Close()
	cache, err := NewWorkerCache(dir, block)
	if err != nil {
		t.Fatal(err)
	}
	defer cache.Close()
	handler := cache.Handler()
	for _, lease := range []string{"wrong", "long", "short", "expired"} {
		response := requestWorkerBlob(handler, upstream.URL, scope, lease, data)
		if response.Code != http.StatusBadGateway {
			t.Fatalf("%s: response status = %d", lease, response.Code)
		}
	}
	sum := sha256.Sum256([]byte(data))
	path := cache.files.path(scope, "cas", &re.Digest{Hash: fmt.Sprintf("%x", sum), SizeBytes: int64(len(data))})
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("bad data appeared in cache: %v", err)
	}
	if temporary, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".upload-*")); len(temporary) != 0 {
		t.Fatalf("temporary files survived malformed responses: %v", temporary)
	}
	first := requestWorkerBlob(handler, upstream.URL, scope, "good", data)
	if first.Code != http.StatusOK || first.Header().Get("X-Bazel-Cache-Hit") != "false" {
		t.Fatalf("valid retry got %d: %s", first.Code, first.Body)
	}
	tooBig := requestWorkerBlob(handler, upstream.URL, scope, "oversized", strings.Repeat("x", int(block)+1))
	if tooBig.Code != http.StatusInsufficientStorage || reads.Load() != 5 {
		t.Fatalf("oversized fill got %d, upstream reads = %d", tooBig.Code, reads.Load())
	}
	next := requestWorkerBlob(handler, upstream.URL, scope, "next", "second")
	if next.Code != http.StatusOK {
		t.Fatalf("second blob got %d: %s", next.Code, next.Body)
	}
	if _, err := os.Stat(first.Body.String()); !os.IsNotExist(err) {
		t.Fatalf("LRU did not evict first blob %x: %v", sum, err)
	}
}

func TestWorkerOriginRejectsNonlocalPlaintextAndURLModifiers(t *testing.T) {
	for _, origin := range []string{
		"http://scheduler.example", "file:///etc/passwd", "https://name:key@scheduler.example",
		"https://scheduler.example/api", "https://scheduler.example/%2f", "https://scheduler.example/?token=secret",
		"https://scheduler.example/#path",
	} {
		if _, err := workerOrigin(origin); err == nil {
			t.Errorf("accepted invalid scheduler origin %q", origin)
		}
	}
	for _, origin := range []string{"http://127.0.0.1:1729/", "http://[::1]:1729", "https://scheduler.example/"} {
		if _, err := workerOrigin(origin); err != nil {
			t.Errorf("rejected valid scheduler origin %q: %v", origin, err)
		}
	}
}
