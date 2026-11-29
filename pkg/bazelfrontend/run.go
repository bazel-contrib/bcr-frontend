package bazelfrontend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

const (
	rawOutput              = pb.OutputFormat_OUTPUT_FORMAT_RAW
	queryProto             = pb.OutputFormat_OUTPUT_FORMAT_QUERY_PROTO
	moduleGraphJSON        = pb.OutputFormat_OUTPUT_FORMAT_MODULE_GRAPH_JSON
	maxOutputFileBytes     = 64 << 20
	maxRetainedOutputBytes = 2 << 30
)

func (s *Service) runOutputPath(id string, format pb.OutputFormat, stderr bool) string {
	if format == queryProto && !stderr {
		return s.queryResultPath(id)
	}
	suffix := ".stdout"
	if stderr {
		suffix = ".stderr"
	}
	return filepath.Join(s.path+".output", id+suffix)
}

func retainedOutputBytes(dir string) (int64, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var total int64
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return 0, err
		}
		total += info.Size()
	}
	return total, nil
}

func (s *Service) removeRunOutput(id string) {
	for _, path := range []string{s.queryResultPath(id), s.runOutputPath(id, rawOutput, false), s.runOutputPath(id, rawOutput, true)} {
		info, err := os.Stat(path)
		if err == nil && os.Remove(path) == nil {
			s.runOutputBytes -= info.Size()
		}
	}
}

func (s *Service) hasModuleGraphOutput(id string) bool {
	info, err := os.Stat(s.runOutputPath(id, moduleGraphJSON, false))
	return err == nil && info.Size() > 0
}

func findRun(frontend *pb.Frontend, id string) *pb.Operation {
	for _, op := range frontend.GetOperations() {
		if op.Id == id {
			return op
		}
	}
	return nil
}

// ReportRun acknowledges one frame at a time. Channel offsets make resending a
// frame safe if either the request or its acknowledgement is lost.
func (s *Service) ReportRun(ctx context.Context, req *pb.ReportRunRequest) (*pb.ReportRunResponse, error) {
	if err := checkCredential(ctx, s.agentToken); err != nil {
		return nil, err
	}
	frame := req.GetResponse()
	size := len(frame.GetStandardOutput()) + len(frame.GetStandardError())
	started := size == 0 && frame.GetState() == running && req.GetOffset() == 0
	if len(req.GetIdentityKey()) != 32 || len(req.GetSessionId()) != 32 || frame.GetCommandId() == "" ||
		!invocationID.MatchString(frame.GetInvocationId()) ||
		(frame.StdoutFormat != rawOutput && frame.StdoutFormat != queryProto && frame.StdoutFormat != moduleGraphJSON) ||
		size > RunChunkSize || (len(frame.StandardError) != 0 && len(frame.StandardOutput) != 0) ||
		(frame.Finished && (size != 0 || req.Offset != 0)) ||
		(!frame.Finished && (frame.ExitCode != nil || (!started && (size == 0 || frame.State != 0)))) {
		return nil, status.Error(codes.InvalidArgument, "invalid command output frame")
	}
	hash := sha256.Sum256(req.IdentityKey)
	id := hex.EncodeToString(hash[:16])
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	f := s.frontends[id]
	if f == nil || !online(f, now) || s.sessions[id] != req.SessionId {
		return nil, status.Error(codes.FailedPrecondition, "frontend session is offline or replaced")
	}
	current := findRun(f, frame.CommandId)
	if current == nil || current.State == queued {
		return nil, status.Error(codes.FailedPrecondition, "command was not assigned to this session")
	}
	if current.InvocationId != "" && current.InvocationId != frame.InvocationId ||
		current.StdoutFormat != 0 && current.StdoutFormat != frame.StdoutFormat ||
		frame.StdoutFormat == queryProto && current.GetCommand().GetCommand() != "query" ||
		frame.StdoutFormat == moduleGraphJSON && current.GetCommand().GetCommand() != "module-graph" {
		return nil, status.Error(codes.InvalidArgument, "command output metadata changed")
	}
	reply := new(pb.ReportRunResponse)
	if current.State != running && current.State != cancelling {
		if frame.Finished && current.State != interrupted && current.InvocationId == frame.InvocationId {
			return reply, nil
		}
		return nil, status.Error(codes.FailedPrecondition, "command is no longer running")
	}

	op := proto.CloneOf(current)
	op.InvocationId = frame.InvocationId
	op.StdoutFormat = frame.StdoutFormat
	if frame.Finished {
		outcome := frame.State
		if outcome != succeeded && outcome != failed && outcome != cancelled {
			return nil, status.Error(codes.InvalidArgument, "invalid command outcome")
		}
		if op.State == cancelling {
			outcome = cancelled
		}
		if outcome != cancelled {
			op.ExitCode = frame.ExitCode
		}
		if op.StdoutFormat == queryProto && outcome != cancelled {
			path := s.queryResultPath(op.Id)
			if _, err := os.Stat(path); err == nil {
				op.QueryResultAvailable = true
			} else if errors.Is(err, os.ErrNotExist) && outcome == succeeded {
				if err := s.writeQueryResult(op.Id, nil); err != nil {
					return nil, status.Errorf(codes.Unavailable, "save empty query result: %v", err)
				}
				op.QueryResultAvailable = true
			}
		}
		// Bazel can emit a usable dependency graph alongside an extension error.
		if op.StdoutFormat == moduleGraphJSON && outcome != cancelled {
			op.ModuleGraphAvailable = s.hasModuleGraphOutput(op.Id)
		}
		finish(op, outcome, now)
	} else if !started {
		stderr := len(frame.StandardError) != 0
		data := frame.StandardOutput
		if stderr {
			data = frame.StandardError
		}
		appended, err := appendRunChunk(s.runOutputPath(op.Id, op.StdoutFormat, stderr), req.Offset, data, maxRetainedOutputBytes-s.runOutputBytes)
		if err != nil {
			return nil, err
		}
		if appended {
			s.runOutputBytes += int64(len(data))
		}
		if appended && (stderr || op.StdoutFormat == rawOutput) {
			tail := append(s.runTails[op.Id], data...)
			tail = append([]byte(nil), tail[max(0, len(tail)-OutputLimit):]...)
			s.runTails[op.Id] = tail
			op.OutputTail = strings.ToValidUTF8(string(tail), "")
		}
	}
	next := &pb.Frontend{
		Id: f.Id, Hostname: f.Hostname, Workspace: f.Workspace, Platform: f.Platform,
		BazelInfo: f.BazelInfo, Resources: f.Resources, InfoError: f.InfoError,
		Online: f.Online, LastSeenMs: f.LastSeenMs,
		Operations: append([]*pb.Operation{op}, f.Operations[1:]...),
	}
	if frame.Finished || current.StdoutFormat == 0 {
		if err := s.commit(next); err != nil {
			return nil, status.Errorf(codes.Unavailable, "persist command state: %s", status.Convert(err).Message())
		}
	} else {
		s.frontends[id] = next
	}
	if frame.Finished {
		delete(s.runTails, op.Id)
	}
	return reply, nil
}

func appendRunChunk(path string, offset uint64, data []byte, remaining int64) (bool, error) {
	file, err := os.OpenFile(path, os.O_RDWR, 0600)
	if errors.Is(err, os.ErrNotExist) {
		if offset != 0 {
			return false, status.Error(codes.OutOfRange, "unexpected command output byte offset")
		}
		if int64(len(data)) > remaining || len(data) > maxOutputFileBytes {
			return false, status.Error(codes.ResourceExhausted, "Bazel Frontend command output exceeded the storage limit")
		}
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return false, status.Errorf(codes.Internal, "open command output directory: %v", err)
		}
		file, err = os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	}
	if err != nil {
		return false, status.Errorf(codes.Internal, "open command output: %v", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return false, status.Errorf(codes.Internal, "stat command output: %v", err)
	}
	size := uint64(info.Size())
	if offset < size && uint64(len(data)) <= size-offset {
		initial := make([]byte, len(data))
		if _, err := file.ReadAt(initial, int64(offset)); err == nil && bytes.Equal(initial, data) {
			return false, nil
		}
	}
	if offset != size {
		return false, status.Error(codes.OutOfRange, "unexpected command output byte offset")
	}
	if int64(len(data)) > remaining || size+uint64(len(data)) > maxOutputFileBytes {
		return false, status.Error(codes.ResourceExhausted, "Bazel Frontend command output exceeded the storage limit")
	}
	if _, err := file.WriteAt(data, int64(offset)); err != nil {
		_ = file.Truncate(int64(size))
		return false, status.Errorf(codes.Internal, "append command output: %v", err)
	}
	return true, nil
}

func (s *Service) Run(req *pb.RunRequest, stream pb.BazelFrontendService_RunServer) error {
	ctx := stream.Context()
	op, err := s.StartCommand(ctx, &pb.StartCommandRequest{
		FrontendId: req.GetFrontendId(), Command: req.GetCommand(),
	})
	if err != nil {
		return err
	}
	if req.GetCommand().GetTerminal() {
		defer func() {
			// Cancel even if the caller disconnected before it received the operation ID.
			cancelCtx := context.WithoutCancel(ctx)
			cancel := &pb.CancelCommandRequest{FrontendId: req.GetFrontendId(), OperationId: op.Id}
			if _, err := s.CancelCommand(cancelCtx, cancel); status.Code(err) == codes.Internal {
				go func() {
					for {
						time.Sleep(time.Second)
						if _, err := s.CancelCommand(cancelCtx, cancel); status.Code(err) != codes.Internal {
							return
						}
					}
				}()
			}
		}()
	}
	if err := stream.Send(&pb.RunResponse{CommandId: op.Id, State: op.State}); err != nil {
		return err
	}
	return s.followRun(ctx, req.GetFrontendId(), op.Id, stream.Send)
}

func (s *Service) followRun(ctx context.Context, frontendID, commandID string, send func(*pb.RunResponse) error) error {
	var stdoutOffset, stderrOffset int64
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		frontend, err := s.GetFrontend(ctx, &pb.GetFrontendRequest{FrontendId: frontendID})
		if err != nil {
			return err
		}
		op := findRun(frontend, commandID)
		if op == nil {
			return status.Error(codes.NotFound, "command is no longer retained")
		}
		format := op.StdoutFormat
		if format == 0 && op.QueryResultAvailable {
			format = queryProto
		}
		progress := false
		if format != 0 {
			for _, stderr := range []bool{false, true} {
				offset := &stdoutOffset
				if stderr {
					offset = &stderrOffset
				}
				path := s.runOutputPath(op.Id, format, stderr)
				err := streamRunOutput(path, offset, func(data []byte) error {
					progress = true
					frame := &pb.RunResponse{CommandId: op.Id, InvocationId: op.InvocationId, StdoutFormat: format}
					if stderr {
						frame.StandardError = data
					} else {
						frame.StandardOutput = data
					}
					return send(frame)
				})
				if err != nil {
					return err
				}
			}
		}
		if progress {
			continue
		}
		if op.FinishedAtMs != 0 {
			response := &pb.RunResponse{
				CommandId: op.Id, InvocationId: op.InvocationId, StdoutFormat: format,
				Finished: true, State: op.State, ExitCode: op.ExitCode,
			}
			// A pre-streaming agent only supplied a combined console tail.
			if op.QueryResultError != "" {
				response.StandardError = []byte(op.QueryResultError + "\n")
			}
			if op.StdoutFormat == 0 {
				response.StandardError = []byte(op.OutputTail)
			}
			return send(response)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func streamRunOutput(path string, offset *int64, send func([]byte) error) error {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	buf := make([]byte, RunChunkSize)
	for range 4 {
		n, err := file.ReadAt(buf, *offset)
		if n != 0 {
			if sendErr := send(buf[:n]); sendErr != nil {
				return sendErr
			}
			*offset += int64(n)
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}
