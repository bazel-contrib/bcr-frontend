//go:build linux || darwin

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"github.com/bazel-contrib/bcr-frontend/pkg/bazelfrontend"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

var frontendWorkspaceMarkers = []string{"MODULE.bazel", "REPO.bazel", "WORKSPACE.bazel", "WORKSPACE"}

func frontendWorkspace() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	for {
		for _, marker := range frontendWorkspaceMarkers {
			if info, err := os.Stat(filepath.Join(dir, marker)); err == nil && !info.IsDir() {
				return dir, nil
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("start the frontend inside a Bazel workspace")
		}
		dir = parent
	}
}

func frontendIdentity(workspace string) ([]byte, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	dir = filepath.Join(dir, "bcr", "frontends")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	hash := sha256.Sum256([]byte(workspace))
	path := filepath.Join(dir, fmt.Sprintf("%x.key", hash[:16]))
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		file, err := os.CreateTemp(dir, ".identity-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(file.Name())
		key := make([]byte, 32)
		_, err = rand.Read(key)
		if err == nil {
			_, err = file.Write(key)
		}
		if err := errors.Join(err, file.Close()); err != nil {
			return nil, err
		}
		if err := os.Link(file.Name(), path); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		data, err = os.ReadFile(path)
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	if len(data) != 32 {
		return nil, errors.New("invalid frontend identity file")
	}
	return data, nil
}

func dialFrontend(address string) (*grpc.ClientConn, error) {
	u, err := url.Parse(address)
	if err != nil || u.Hostname() == "" || u.Port() == "" || u.User != nil ||
		u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("set BCR_FRONTEND_BACKEND to grpc://localhost:1975 or a grpcs://host:port endpoint")
	}
	var transport credentials.TransportCredentials
	switch u.Scheme {
	case "grpc":
		ip := net.ParseIP(u.Hostname())
		if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return nil, errors.New("plaintext frontend gRPC requires a loopback endpoint")
		}
		transport = insecure.NewCredentials()
	case "grpcs":
		transport = credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12})
	default:
		return nil, errors.New("frontend backend URL requires grpc:// or grpcs://")
	}
	return grpc.NewClient(u.Host, grpc.WithTransportCredentials(transport))
}

func runFrontend(args []string) error {
	if len(args) != 0 {
		return errors.New("usage: bazelisk frontend")
	}
	token, err := bazelfrontend.ReadToken(os.Getenv("BCR_FRONTEND_AGENT_TOKEN_FILE"))
	if err != nil {
		return fmt.Errorf("BCR_FRONTEND_AGENT_TOKEN_FILE: %w", err)
	}
	conn, err := dialFrontend(os.Getenv("BCR_FRONTEND_BACKEND"))
	if err != nil {
		return err
	}
	defer conn.Close()
	workspace, err := frontendWorkspace()
	if err != nil {
		return err
	}
	key, err := frontendIdentity(workspace)
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	host, err := os.Hostname()
	if err != nil {
		return err
	}
	session := make([]byte, 16)
	if _, err := rand.Read(session); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	client := pb.NewBazelFrontendServiceClient(conn)
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
	info := &pb.Frontend{Hostname: host, Workspace: workspace, Platform: runtime.GOOS + "/" + runtime.GOARCH}
	infoCtx, cancelInfo := context.WithTimeout(ctx, 30*time.Second)
	info.BazelInfo, info.InfoError = loadFrontendBazelInfo(infoCtx, exe, workspace)
	cancelInfo()
	info.Resources = frontendResources(workspace)
	req := &pb.ExchangeRequest{IdentityKey: key, SessionId: fmt.Sprintf("%x", session), Frontend: info}
	var cancelRun context.CancelFunc
	var done <-chan *pb.Operation
	var output *tailBuffer
	defer func() {
		if cancelRun != nil {
			cancelRun()
			<-done
		}
	}()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	resources := make(chan *pb.Resources, 1)
	go sampleFrontendResources(ctx, workspace, resources)
	var lastContact time.Time
	var lastError string
	for ctx.Err() == nil {
		select {
		case req.Completed = <-done:
			cancelRun()
			cancelRun, done = nil, nil
			req.ActiveOperationId = ""
			req.ActiveInvocationId, req.ActiveOutputTail = "", ""
			output = nil
		default:
		}
		if output != nil {
			req.ActiveOutputTail = output.snapshot()
		}
		select {
		case info.Resources = <-resources:
		default:
		}
		rpcCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		reply, err := client.Exchange(rpcCtx, req)
		cancel()
		if err != nil {
			if ctx.Err() == nil && err.Error() != lastError {
				fmt.Fprintln(os.Stderr, "frontend connection:", err)
				lastError = err.Error()
			}
			if cancelRun != nil && time.Since(lastContact) > 14*time.Second {
				cancelRun()
			}
		} else {
			if lastContact.IsZero() || lastError != "" {
				fmt.Fprintf(os.Stderr, "frontend connected for %s\n", workspace)
			}
			lastContact, lastError = time.Now(), ""
			req.Completed = nil
			if cancelRun != nil && reply.CancelOperationId == req.ActiveOperationId {
				cancelRun()
			}
			if op := reply.Operation; op != nil && done == nil && ctx.Err() == nil {
				var runCtx context.Context
				runCtx, cancelRun = context.WithCancel(ctx)
				req.ActiveOperationId = op.Id
				req.ActiveInvocationId = makeInvocationID()
				output = &tailBuffer{limit: bazelfrontend.OutputLimit}
				finished := make(chan *pb.Operation, 1)
				done = finished
				go func(id string, tail *tailBuffer) {
					finished <- runFrontendOperation(runCtx, exe, workspace, op, id, tail)
				}(req.ActiveInvocationId, output)
			}
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
	return nil
}

func loadFrontendBazelInfo(ctx context.Context, exe, workspace string) (map[string]string, string) {
	output := tailBuffer{limit: 64 << 10}
	ok := runFrontendProcess(ctx, exe, workspace, []string{"info"}, &output, &output)
	if ok != nil {
		return nil, "Could not collect bazel info: " + ok.Error()
	}
	info := make(map[string]string)
	for _, line := range strings.Split(output.snapshot(), "\n") {
		key, value, found := strings.Cut(line, ": ")
		if found && len(key) <= 128 && len(info) < 128 && !strings.ContainsAny(key, " \r\t") {
			info[key] = cleanFrontendText(value, 4096)
		}
	}
	return info, ""
}

type tailBuffer struct {
	mu    sync.Mutex
	data  []byte
	limit int
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(p)
	if n >= b.limit {
		b.data = append(b.data[:0], p[n-b.limit:]...)
	} else {
		drop := max(0, len(b.data)+n-b.limit)
		b.data = append(b.data[:copy(b.data, b.data[drop:])], p...)
	}
	return n, nil
}

func (b *tailBuffer) snapshot() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return cleanFrontendText(string(b.data), b.limit)
}

func cleanFrontendText(s string, limit int) string {
	return strings.ToValidUTF8(s[max(0, len(s)-limit):], "")
}

type queryOutput struct {
	data     bytes.Buffer
	overflow bool
}

func (q *queryOutput) Write(data []byte) (int, error) {
	if !q.overflow {
		if len(data) <= bazelfrontend.QueryResultLimit-q.data.Len() {
			_, _ = q.data.Write(data)
		} else {
			q.overflow = true
		}
	}
	return len(data), nil
}

// frontendQueryFormat returns the last explicit output format. Arguments after
// the flag terminator belong to the command, not its option parser.
func frontendQueryFormat(args []string) (string, bool) {
	var format string
	specified := false
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		flag, value, equals := strings.Cut(args[i], "=")
		if flag != "--output" {
			continue
		}
		specified = true
		if !equals && i+1 < len(args) && args[i+1] != "--" {
			i++
			value = args[i]
		}
		format = value
	}
	return format, specified
}

func runFrontendOperation(ctx context.Context, exe, workspace string, op *pb.Operation, id string, output *tailBuffer) *pb.Operation {
	result := &pb.Operation{Id: op.Id, InvocationId: id}
	cmd := op.GetCommand()
	if err := bazelfrontend.ValidateCommand(cmd); err != nil {
		result.State = pb.OperationState_OPERATION_STATE_FAILED
		result.OutputTail = err.Error()
		return result
	}
	args := append([]string(nil), cmd.StartupArgs...)
	if cmd.Invoke {
		args = append(args, "invoke")
	}
	args = append(append(args, cmd.Command), cmd.Args...)
	at := slices.Index(args, "--")
	if at < 0 {
		at = len(args)
	}
	flags := []string{"--invocation_id=" + id}
	var query *queryOutput
	var stdout io.Writer = output
	if cmd.Command == "query" {
		format, specified := frontendQueryFormat(cmd.Args)
		if !specified {
			format = "proto"
			flags = append(flags, "--output=proto")
		}
		if format == "proto" {
			query = new(queryOutput)
			stdout = query
		}
	}
	args = slices.Insert(args, at, flags...)
	err := runFrontendProcess(ctx, exe, workspace, args, stdout, output)
	switch {
	case ctx.Err() != nil:
		result.State = pb.OperationState_OPERATION_STATE_CANCELLED
	case err == nil:
		result.State = pb.OperationState_OPERATION_STATE_SUCCEEDED
		result.ExitCode = new(int32)
	default:
		result.State = pb.OperationState_OPERATION_STATE_FAILED
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code := int32(exit.ExitCode())
			result.ExitCode = &code
		} else {
			fmt.Fprintln(output, err)
		}
	}
	result.OutputTail = output.snapshot()
	if query != nil {
		if query.overflow {
			result.QueryResultError = "The query protobuf exceeded 1 MiB. Try a narrower query or a text output format."
		} else if err == nil || query.data.Len() != 0 {
			result.QueryResultAvailable = true
			result.QueryResult = query.data.Bytes()
		}
	}
	return result
}

func runFrontendProcess(ctx context.Context, exe, workspace string, args []string, stdout, stderr io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir, cmd.Stdout, cmd.Stderr = workspace, stdout, stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 3 * time.Second
	env := cmd.Environ()
	cmd.Env = make([]string, 0, len(env))
	for _, item := range env {
		if !strings.HasPrefix(item, "BCR_FRONTEND_") {
			cmd.Env = append(cmd.Env, item)
		}
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		pgid := -cmd.Process.Pid
		_ = syscall.Kill(pgid, syscall.SIGINT)
		timer := time.NewTimer(3 * time.Second)
		defer timer.Stop()
		select {
		case <-done:
			_ = syscall.Kill(pgid, syscall.SIGKILL)
		case <-timer.C:
			_ = syscall.Kill(pgid, syscall.SIGKILL)
			<-done
		}
		return ctx.Err()
	}
}

func sampleFrontendResources(ctx context.Context, workspace string, out chan<- *pb.Resources) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	var cpu cpuSample
	for {
		resources := frontendResources(workspace)
		resources.CpuIdlePercent = cpu.read(ctx)
		select {
		case out <- resources:
		case <-ctx.Done():
			return
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}

func frontendResources(workspace string) *pb.Resources {
	resources := &pb.Resources{LogicalCpus: uint32(runtime.NumCPU())}
	var disk syscall.Statfs_t
	if syscall.Statfs(workspace, &disk) == nil {
		resources.DiskTotalBytes = uint64(disk.Blocks) * uint64(disk.Bsize)
		resources.DiskAvailableBytes = uint64(disk.Bavail) * uint64(disk.Bsize)
	}
	readFrontendMemory(resources)
	return resources
}

func frontendUint(s string) uint64 {
	n, _ := strconv.ParseUint(s, 10, 64)
	return n
}
