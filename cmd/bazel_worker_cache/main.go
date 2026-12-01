package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/bazel-contrib/bcr-frontend/pkg/remotecache"
)

func privateDirectory(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%s must be a private directory owned by the service user", path)
	}
	return nil
}

func listen(socket string) (*net.UnixListener, error) {
	if info, err := os.Lstat(socket); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("socket path %s is occupied by a non-socket file", socket)
		}
		if conn, err := net.DialTimeout("unix", socket, time.Second); err == nil {
			conn.Close()
			return nil, fmt.Errorf("worker cache address %s is already in use", socket)
		} else if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		if err := os.Remove(socket); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
}

func run(socket, dir string, maxBytes int64) error {
	if !filepath.IsAbs(socket) || !filepath.IsAbs(dir) {
		return fmt.Errorf("provide absolute --socket and --cache-dir paths")
	}
	if err := privateDirectory(filepath.Dir(socket)); err != nil {
		return err
	}
	if err := privateDirectory(dir); err != nil {
		return err
	}
	cache, err := remotecache.NewWorkerCache(dir, maxBytes)
	if err != nil {
		return err
	}
	defer cache.Close()
	listener, err := listen(socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := os.Chmod(socket, 0600); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	server := &http.Server{
		Handler: cache.Handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second,
		MaxHeaderBytes: 8 << 10,
		BaseContext:    func(net.Listener) context.Context { return ctx },
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	log.Printf("worker input cache listening on %s with a %d-byte disk budget", socket, maxBytes)
	select {
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	case err := <-serveErr:
		return err
	}
}

func main() {
	socket := flag.String("socket", "", "private Unix socket path")
	dir := flag.String("cache-dir", "", "dedicated private CAS directory")
	maxBytes := flag.Int64("max-bytes", 0, "positive disk budget in bytes")
	flag.Parse()
	if err := run(*socket, *dir, *maxBytes); err != nil {
		log.Fatal(err)
	}
}
