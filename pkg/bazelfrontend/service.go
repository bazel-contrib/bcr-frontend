// Package bazelfrontend brokers commands between authenticated controllers
// and Bazelisk agents in operator-selected workspaces.
package bazelfrontend

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

var invocationID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

const (
	agentTimeout           = 20 * time.Second
	maxFrontends           = 128
	historyLimit           = 25
	OutputLimit            = 16 << 10
	legacyQueryResultLimit = 1 << 20
	RunChunkSize           = 64 << 10
	queued                 = pb.OperationState_OPERATION_STATE_QUEUED
	running                = pb.OperationState_OPERATION_STATE_RUNNING
	cancelling             = pb.OperationState_OPERATION_STATE_CANCELLING
	succeeded              = pb.OperationState_OPERATION_STATE_SUCCEEDED
	failed                 = pb.OperationState_OPERATION_STATE_FAILED
	cancelled              = pb.OperationState_OPERATION_STATE_CANCELLED
	interrupted            = pb.OperationState_OPERATION_STATE_INTERRUPTED
)

type Service struct {
	pb.UnimplementedBazelFrontendServiceServer
	mu             sync.Mutex
	frontends      map[string]*pb.Frontend
	sessions       map[string]string
	runTails       map[string][]byte
	runOutputBytes int64
	path           string
	agentToken     string
	controlToken   string
}

func Open(path, agentToken, controlToken string) (*Service, error) {
	if len(agentToken) < 32 || len(controlToken) < 32 || agentToken == controlToken {
		return nil, errors.New("Bazel Frontend requires distinct agent and control tokens of at least 32 characters")
	}
	s := &Service{
		path: path, agentToken: agentToken, controlToken: controlToken,
		frontends: make(map[string]*pb.Frontend), sessions: make(map[string]string),
		runTails: make(map[string][]byte),
	}
	for _, dir := range []string{path + ".output", path + ".queries"} {
		total, err := retainedOutputBytes(dir)
		if err != nil {
			return nil, err
		}
		s.runOutputBytes += total
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &s.frontends); err != nil || s.frontends == nil {
		return nil, errors.New("invalid Bazel Frontend state file")
	}
	now := time.Now()
	dirty := false
	for _, frontend := range s.frontends {
		if frontend == nil {
			return nil, errors.New("invalid Bazel Frontend state file")
		}
		frontend.Online = false
		if op := pending(frontend); op != nil {
			finish(op, interrupted, now)
			dirty = true
		}
		for _, op := range frontend.Operations {
			if op.State == failed && op.StdoutFormat == moduleGraphJSON &&
				!op.ModuleGraphAvailable && s.hasModuleGraphOutput(op.Id) {
				op.ModuleGraphAvailable = true
				dirty = true
			}
		}
	}
	if dirty {
		return s, s.save()
	}
	return s, nil
}

func (s *Service) save() error {
	file, err := os.CreateTemp(filepath.Dir(s.path), ".bazel-frontend-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(s.frontends)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), s.path)
}

// commit replaces one frontend atomically while the service lock is held.
func (s *Service) commit(frontend *pb.Frontend) error {
	old := s.frontends[frontend.Id]
	s.frontends[frontend.Id] = frontend
	if err := s.save(); err != nil {
		if old == nil {
			delete(s.frontends, frontend.Id)
		} else {
			s.frontends[frontend.Id] = old
		}
		return status.Errorf(codes.Internal, "save frontend state: %v", err)
	}
	return nil
}

func authorized(header, token string) bool {
	key, ok := strings.CutPrefix(header, "Bearer ")
	return ok && subtle.ConstantTimeCompare([]byte(key), []byte(token)) == 1
}

func checkCredential(ctx context.Context, token string) error {
	values := metadata.ValueFromIncomingContext(ctx, "authorization")
	if len(values) != 1 || !authorized(values[0], token) {
		return status.Error(codes.Unauthenticated, "invalid Bazel Frontend credential")
	}
	return nil
}

func pending(frontend *pb.Frontend) *pb.Operation {
	if len(frontend.Operations) == 0 {
		return nil
	}
	op := frontend.Operations[0]
	switch op.GetState() {
	case queued, running, cancelling:
		return op
	default:
		return nil
	}
}

func finish(op *pb.Operation, state pb.OperationState, now time.Time) {
	op.State = state
	op.FinishedAtMs = now.UnixMilli()
}

func online(frontend *pb.Frontend, now time.Time) bool {
	return frontend.Online && now.Sub(time.UnixMilli(frontend.LastSeenMs)) < agentTimeout
}

func (s *Service) expire(now time.Time) error {
	for id, frontend := range s.frontends {
		if !frontend.Online || online(frontend, now) {
			continue
		}
		next := proto.CloneOf(frontend)
		next.Online = false
		if op := pending(next); op != nil {
			finish(op, interrupted, now)
			if err := s.commit(next); err != nil {
				return err
			}
			delete(s.runTails, op.Id)
		} else {
			s.frontends[id] = next
		}
		delete(s.sessions, id)
	}
	return nil
}

func validAgent(req *pb.ExchangeRequest) bool {
	info := req.GetFrontend()
	if len(req.GetIdentityKey()) != 32 || len(req.GetSessionId()) != 32 || info == nil ||
		len(info.Hostname) > 255 || len(info.Workspace) > 4096 || len(info.Platform) > 128 ||
		len(info.InfoError) > 4096 || len(info.BazelInfo) > 128 {
		return false
	}
	for key, value := range info.BazelInfo {
		if len(key) > 128 || len(value) > 4096 {
			return false
		}
	}
	return true
}

func (s *Service) Exchange(ctx context.Context, req *pb.ExchangeRequest) (*pb.ExchangeResponse, error) {
	if err := checkCredential(ctx, s.agentToken); err != nil {
		return nil, err
	}
	if !validAgent(req) {
		return nil, status.Error(codes.InvalidArgument, "invalid frontend registration")
	}
	hash := sha256.Sum256(req.IdentityKey)
	id := hex.EncodeToString(hash[:16])
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if err := s.expire(now); err != nil {
		return nil, err
	}
	previous := s.frontends[id]
	session := s.sessions[id]
	if session != "" && session != req.SessionId {
		return nil, status.Error(codes.AlreadyExists, "this frontend already has an online session")
	}
	var retired *pb.Frontend
	if previous == nil && len(s.frontends) >= maxFrontends {
		for _, candidate := range s.frontends {
			if !candidate.Online && (retired == nil || candidate.LastSeenMs < retired.LastSeenMs ||
				(candidate.LastSeenMs == retired.LastSeenMs && candidate.Id < retired.Id)) {
				retired = candidate
			}
		}
		if retired == nil {
			return nil, status.Error(codes.ResourceExhausted, "frontend registration limit reached")
		}
	}
	info := req.Frontend
	next := &pb.Frontend{
		Id: id, Hostname: info.Hostname, Workspace: info.Workspace, Platform: info.Platform,
		BazelInfo: info.BazelInfo, Resources: info.Resources, InfoError: info.InfoError,
		Online: true, LastSeenMs: now.UnixMilli(),
	}
	dirty := previous == nil
	if previous != nil {
		next.Operations = previous.Operations
	}
	reply := new(pb.ExchangeResponse)
	if current := pending(next); current != nil {
		op := proto.CloneOf(current)
		switch {
		case req.GetCompleted().GetId() == op.Id && op.State != queued:
			result := req.Completed
			// Accept only the outcome of the assigned command, never the
			// command or timestamps supplied in a completion report.
			outcome := result.State
			if op.State == cancelling {
				outcome = cancelled
			} else if outcome != succeeded && outcome != failed && outcome != cancelled {
				return nil, status.Error(codes.InvalidArgument, "invalid command outcome")
			}
			if outcome != cancelled {
				op.ExitCode = result.ExitCode
			}
			updateOperationOutput(op, result.InvocationId, result.OutputTail)
			if op.StdoutFormat != 0 && outcome == failed && result.OutputTail != "" {
				op.QueryResultError = result.OutputTail
			}
			if op.StdoutFormat == 0 && op.GetCommand().GetCommand() == "query" {
				s.recordQueryResult(op, result)
			}
			finish(op, outcome, now)
		case op.State == cancelling:
			if req.ActiveOperationId == op.Id {
				updateOperationOutput(op, req.ActiveInvocationId, req.ActiveOutputTail)
				reply.CancelOperationId = op.Id
			} else {
				finish(op, cancelled, now)
			}
		case req.ActiveOperationId == "" && op.State == queued:
			op.State = running
			op.StartedAtMs = now.UnixMilli()
			reply.Operation = op
		case req.ActiveOperationId == "" && op.State == running:
			// Retry delivery if the agent missed the response.
			reply.Operation = op
		case req.ActiveOperationId == op.Id && op.State == running:
			updateOperationOutput(op, req.ActiveInvocationId, req.ActiveOutputTail)
		}
		if !proto.Equal(current, op) {
			next.Operations = append([]*pb.Operation{op}, next.Operations[1:]...)
			dirty = dirty || op.State != current.State || op.InvocationId != current.InvocationId
		}
	}
	if req.ActiveOperationId != "" && pending(next).GetId() != req.ActiveOperationId {
		reply.CancelOperationId = req.ActiveOperationId
	}
	if dirty {
		if retired != nil {
			delete(s.frontends, retired.Id)
		}
		if err := s.commit(next); err != nil {
			if retired != nil {
				s.frontends[retired.Id] = retired
			}
			return nil, err
		}
		if retired != nil {
			for _, op := range retired.Operations {
				s.removeRunOutput(op.Id)
			}
		}
		if previous != nil && pending(next) == nil {
			delete(s.runTails, pending(previous).GetId())
		}
	} else {
		s.frontends[id] = next
	}
	s.sessions[id] = req.SessionId
	return reply, nil
}

func updateOperationOutput(op *pb.Operation, id, output string) {
	if op.InvocationId == "" && invocationID.MatchString(id) {
		op.InvocationId = id
	}
	if output != "" && (id == op.InvocationId || id == "") {
		op.OutputTail = strings.ToValidUTF8(output[max(0, len(output)-OutputLimit):], "")
	}
}

func (s *Service) ListFrontends(ctx context.Context, _ *pb.ListFrontendsRequest) (*pb.ListFrontendsResponse, error) {
	if err := checkCredential(ctx, s.controlToken); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.expire(time.Now()); err != nil {
		return nil, err
	}
	result := new(pb.ListFrontendsResponse)
	for _, frontend := range s.frontends {
		result.Frontends = append(result.Frontends, &pb.Frontend{
			Id: frontend.Id, Hostname: frontend.Hostname, Platform: frontend.Platform, Workspace: frontend.Workspace,
			Online: frontend.Online, LastSeenMs: frontend.LastSeenMs,
		})
	}
	sort.Slice(result.Frontends, func(i, j int) bool {
		a, b := result.Frontends[i], result.Frontends[j]
		if a.Online != b.Online {
			return a.Online
		}
		if a.Hostname != b.Hostname {
			return a.Hostname < b.Hostname
		}
		if a.Workspace != b.Workspace {
			return a.Workspace < b.Workspace
		}
		return a.Id < b.Id
	})
	return result, nil
}

func (s *Service) lookup(id string, now time.Time) (*pb.Frontend, error) {
	if err := s.expire(now); err != nil {
		return nil, err
	}
	f := s.frontends[id]
	if f == nil {
		return nil, status.Error(codes.NotFound, "frontend not found")
	}
	return f, nil
}

func (s *Service) GetFrontend(ctx context.Context, req *pb.GetFrontendRequest) (*pb.Frontend, error) {
	if err := checkCredential(ctx, s.controlToken); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lookup(req.GetFrontendId(), time.Now())
}

func ValidateCommand(cmd *pb.Command) error {
	switch cmd.GetCommand() {
	case "build", "test", "run", "query", "module-graph":
	case "analyze-profile", "aquery", "canonicalize-flags", "clean", "config", "coverage", "cquery",
		"dump", "fetch", "help", "info", "license", "mobile-install", "mod", "print_action", "shutdown", "sync", "vendor", "version",
		"--help", "-h", "--version":
		if !cmd.GetTerminal() {
			return status.Error(codes.InvalidArgument, "this command requires a terminal client")
		}
	default:
		if cmd.GetTerminal() {
			return status.Errorf(codes.InvalidArgument, "cannot forward Bazel command %q", cmd.GetCommand())
		}
		return status.Error(codes.InvalidArgument, "expected build, test, run, query, or module-graph")
	}
	if cmd.Invoke && cmd.Command != "build" {
		return status.Error(codes.InvalidArgument, "invoke capture requires build")
	}
	size := 0
	for _, args := range [][]string{cmd.StartupArgs, cmd.Args} {
		if len(args) > 256 {
			return status.Error(codes.InvalidArgument, "too many arguments")
		}
		for _, arg := range args {
			size += len(arg)
			if !utf8.ValidString(arg) || strings.ContainsRune(arg, 0) || size > 32<<10 {
				return status.Error(codes.InvalidArgument, "invalid or oversized command arguments")
			}
		}
	}
	for _, arg := range cmd.StartupArgs {
		flag, _, _ := strings.Cut(arg, "=")
		if !strings.HasPrefix(flag, "--") || len(flag) < 3 ||
			flag == "--output" || flag == "--multi-help" || flag == "--allow-unknown-command" {
			return status.Error(codes.InvalidArgument, "use --flag or --flag=value for Bazel startup arguments")
		}
	}
	for _, arg := range cmd.Args {
		if arg == "--" {
			break
		}
		if flag, _, _ := strings.Cut(arg, "="); flag == "--invocation_id" {
			return status.Error(codes.InvalidArgument, "the frontend assigns --invocation_id automatically")
		}
		if cmd.Command == "module-graph" && (arg == "--output" || strings.HasPrefix(arg, "--output=")) {
			return status.Error(codes.InvalidArgument, "Module Graph uses --output=json")
		}
	}
	return nil
}

func (s *Service) StartCommand(ctx context.Context, req *pb.StartCommandRequest) (*pb.Operation, error) {
	if err := checkCredential(ctx, s.controlToken); err != nil {
		return nil, err
	}
	if err := ValidateCommand(req.GetCommand()); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	f, err := s.lookup(req.GetFrontendId(), now)
	if err != nil {
		return nil, err
	}
	if !f.Online || pending(f) != nil {
		return nil, status.Error(codes.FailedPrecondition, "frontend must be online and idle")
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return nil, status.Error(codes.Internal, "could not generate operation ID")
	}
	op := &pb.Operation{
		Id: hex.EncodeToString(id), Command: req.Command, State: queued, QueuedAtMs: now.UnixMilli(),
	}
	next := proto.CloneOf(f)
	var expired []*pb.Operation
	keep := make([]*pb.Operation, 0, len(next.Operations)+1)
	keep = append(keep, op)
	count := 1
	for _, previous := range next.Operations {
		if previous.GetCommand().GetCommand() == op.Command.Command {
			count++
			if count > historyLimit {
				expired = append(expired, previous)
				continue
			}
		}
		keep = append(keep, previous)
	}
	next.Operations = keep
	if err := s.commit(next); err != nil {
		return nil, err
	}
	for _, old := range expired {
		s.removeRunOutput(old.Id)
	}
	return op, nil
}

func (s *Service) CancelCommand(ctx context.Context, req *pb.CancelCommandRequest) (*pb.Operation, error) {
	if err := checkCredential(ctx, s.controlToken); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	f, err := s.lookup(req.GetFrontendId(), now)
	if err != nil {
		return nil, err
	}
	op := pending(f)
	if op == nil || op.Id != req.GetOperationId() {
		return nil, status.Error(codes.FailedPrecondition, "operation is no longer active")
	}
	if op.State == cancelling {
		return op, nil
	}
	next := proto.CloneOf(f)
	op = next.Operations[0]
	if op.State == queued {
		finish(op, cancelled, now)
	} else {
		op.State = cancelling
	}
	return op, s.commit(next)
}

func ReadToken(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read token file: %w", err)
	}
	return strings.TrimSpace(string(b)), nil
}
