package remotecache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	re "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// WorkerCache fills a private, host-local CAS through the worker's current lease.
// The socket and disk directory must be restricted to the worker service account.
type WorkerCache struct {
	files   *fileCache
	client  *http.Client
	mu      sync.Mutex
	filling map[string]chan struct{}
}

// NewWorkerCache opens a persistent CAS with a shared disk budget.
func NewWorkerCache(dir string, maxBytes int64) (*WorkerCache, error) {
	files, err := NewBoundedFileCache(dir, maxBytes)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.MaxIdleConnsPerHost = 32
	return &WorkerCache{
		files: files,
		client: &http.Client{
			Transport:     transport,
			Timeout:       120 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		filling: make(map[string]chan struct{}),
	}, nil
}

func (c *WorkerCache) Close() error {
	c.client.CloseIdleConnections()
	return c.files.Close()
}

func (c *WorkerCache) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/{scope}/{session}/{lease}/{hash}/{size}", c.get)
	return mux
}

func (c *WorkerCache) get(w http.ResponseWriter, r *http.Request) {
	scope, session, lease := r.PathValue("scope"), r.PathValue("session"), r.PathValue("lease")
	size, err := strconv.ParseInt(r.PathValue("size"), 10, 64)
	digest := &re.Digest{Hash: r.PathValue("hash"), SizeBytes: size}
	origin, originErr := workerOrigin(r.Header.Get("X-Bazel-Worker-Origin"))
	credential := r.Header.Get("Authorization")
	if err != nil || size > 4<<30 || checkDigest(digest) != nil || !isHex(scope, 64) ||
		!workerID(session) || !workerID(lease) || originErr != nil ||
		!strings.HasPrefix(credential, "Bearer ") || len(credential) <= len("Bearer ") {
		http.Error(w, "invalid worker CAS request", http.StatusBadRequest)
		return
	}
	origin.Path = fmt.Sprintf("/api/remote-execution/worker/%s/%s/blobs/%s/%d", session, lease, digest.Hash, size)
	path := c.files.path(scope, "cas", digest)
	hit, err := c.load(r.Context(), scope, digest, path, origin, credential)
	if err != nil {
		code := http.StatusBadGateway
		if status.Code(err) == codes.ResourceExhausted {
			code = http.StatusInsufficientStorage
		}
		http.Error(w, "local CAS could not supply the blob", code)
		return
	}
	// The worker opens this immutable file directly so it can use a filesystem
	// clone. An eviction before it opens the file is handled as a cache miss.
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Bazel-Cache-Hit", strconv.FormatBool(hit))
	fmt.Fprint(w, path)
}

func workerID(id string) bool {
	return id != "" && len(id) <= 128 && strings.Trim(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") == ""
}

func workerOrigin(raw string) (*url.URL, error) {
	origin, err := url.Parse(raw)
	if err != nil || origin.Hostname() == "" || origin.User != nil || origin.RawQuery != "" ||
		origin.ForceQuery || origin.Fragment != "" || origin.RawPath != "" || (origin.Path != "" && origin.Path != "/") {
		return nil, fmt.Errorf("invalid scheduler origin")
	}
	if origin.Scheme != "https" && (origin.Scheme != "http" || !net.ParseIP(origin.Hostname()).IsLoopback()) {
		return nil, fmt.Errorf("scheduler origin must use HTTPS or loopback HTTP")
	}
	return origin, nil
}

func (c *WorkerCache) load(ctx context.Context, scope string, digest *re.Digest, path string, origin *url.URL, credential string) (bool, error) {
	for {
		c.mu.Lock()
		err := c.files.hasBlob(scope, digest)
		// Empty blobs do not have a backing file in the REAPI file cache.
		if err == nil && digest.SizeBytes == 0 {
			_, closeFile, openErr := c.files.open(path)
			err = openErr
			if openErr == nil {
				closeFile()
			}
		}
		if status.Code(err) != codes.NotFound {
			c.mu.Unlock()
			return err == nil, err
		}
		if done := c.filling[path]; done != nil {
			c.mu.Unlock()
			select {
			case <-ctx.Done():
				return false, ctx.Err()
			case <-done:
				// A failed fill belongs to its lease. Try with this caller's lease.
				continue
			}
		}
		done := make(chan struct{})
		c.filling[path] = done
		c.mu.Unlock()
		err = c.fill(ctx, digest, path, origin, credential)
		c.mu.Lock()
		delete(c.filling, path)
		close(done)
		c.mu.Unlock()
		return false, err
	}
}

func (c *WorkerCache) fill(ctx context.Context, digest *re.Digest, path string, origin *url.URL, credential string) error {
	upload, err := c.files.startUpload(path, digest.SizeBytes)
	if err != nil {
		return err
	}
	defer upload.release()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", credential)
	response, err := c.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("scheduler CAS returned HTTP %d", response.StatusCode)
	}
	hash := sha256.New()
	if _, err := io.CopyN(io.MultiWriter(upload.file, hash), response.Body, digest.SizeBytes); err != nil {
		return err
	}
	// Check for trailing bytes without writing beyond the disk reservation.
	var extra [1]byte
	if _, err := io.ReadFull(response.Body, extra[:]); err != io.EOF || hex.EncodeToString(hash.Sum(nil)) != digest.Hash {
		return fmt.Errorf("scheduler CAS data does not match its digest")
	}
	return upload.publish()
}
