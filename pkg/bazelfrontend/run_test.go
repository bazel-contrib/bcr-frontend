package bazelfrontend

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type disconnectedRunStream struct {
	pb.BazelFrontendService_RunServer
	ctx context.Context
}

func (s disconnectedRunStream) Context() context.Context { return s.ctx }
func (disconnectedRunStream) Send(*pb.RunResponse) error { return io.ErrClosedPipe }

func TestAppendRunChunkStorageLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "command.output")
	if appended, err := appendRunChunk(path, 1, []byte("xyz"), 3); appended || status.Code(err) != codes.OutOfRange {
		t.Fatalf("first append with nonzero offset = %v, %v", appended, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("rejected frame created an output file: %v", err)
	}
	if appended, err := appendRunChunk(path, 0, []byte("xyz"), 3); !appended || err != nil {
		t.Fatalf("initial append = %v, %v", appended, err)
	}
	if appended, err := appendRunChunk(path, 0, []byte("xyz"), 0); appended || err != nil {
		t.Fatalf("retry after reaching limit = %v, %v", appended, err)
	}
	if appended, err := appendRunChunk(path, 3, []byte("!"), 0); appended || status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("append beyond limit = %v, %v", appended, err)
	}
	if content, err := os.ReadFile(path); err != nil || string(content) != "xyz" {
		t.Fatalf("retained content = %q, %v", content, err)
	}
}

func TestRunDisconnectBeforeAcknowledgment(t *testing.T) {
	for _, tc := range []struct {
		name     string
		terminal bool
		want     pb.OperationState
	}{
		{"terminal cancels", true, cancelled},
		{"observer detaches", false, queued},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, err := Open(filepath.Join(t.TempDir(), "commands.json"), agentKey, controlKey)
			if err != nil {
				t.Fatal(err)
			}
			agent := metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+agentKey))
			controller := metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+controlKey))
			if _, err := s.Exchange(agent, &pb.ExchangeRequest{
				IdentityKey: make([]byte, 32), SessionId: strings.Repeat("b", 32),
				Frontend: &pb.Frontend{Hostname: "worker"},
			}); err != nil {
				t.Fatal(err)
			}
			list, err := s.ListFrontends(controller, nil)
			if err != nil || len(list.GetFrontends()) != 1 {
				t.Fatalf("expected registered frontend: %v (%v)", list, err)
			}
			id := list.Frontends[0].Id
			err = s.Run(&pb.RunRequest{
				FrontendId: id,
				Command:    &pb.Command{Command: "build", Terminal: tc.terminal},
			}, disconnectedRunStream{ctx: controller})
			if err != io.ErrClosedPipe {
				t.Fatalf("expected stream to close: %v", err)
			}
			f, err := s.GetFrontend(controller, &pb.GetFrontendRequest{FrontendId: id})
			if err != nil || len(f.GetOperations()) != 1 || f.Operations[0].State != tc.want {
				t.Fatalf("expected operation state %v: %v (%v)", tc.want, f, err)
			}
		})
	}
}

func TestReportRunLargeQuery(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "commands.json"), agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	auth := func(key string) context.Context {
		return metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+key))
	}
	agent, controller := auth(agentKey), auth(controlKey)
	registration := &pb.ExchangeRequest{
		IdentityKey: make([]byte, 32), SessionId: strings.Repeat("b", 32),
		Frontend: &pb.Frontend{Hostname: "machine"},
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListFrontends(controller, nil)
	if err != nil || len(list.GetFrontends()) != 1 {
		t.Fatalf("expected registered frontend: %v (%v)", list, err)
	}
	frontendID := list.Frontends[0].Id
	op, err := s.StartCommand(controller, &pb.StartCommandRequest{
		FrontendId: frontendID, Command: &pb.Command{Command: "query"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	const invocation = "23034c0f-2683-487a-ba6d-eafd3c835db2"
	send := func(frame *pb.RunResponse, offset uint64) error {
		frame.CommandId, frame.InvocationId, frame.StdoutFormat = op.Id, invocation, queryProto
		_, err := s.ReportRun(agent, &pb.ReportRunRequest{
			IdentityKey: registration.IdentityKey, SessionId: registration.SessionId,
			Response: frame, Offset: offset,
		})
		return err
	}
	if err := send(&pb.RunResponse{State: running}, 0); err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte("large query output"), 3000)
	want := bytes.Repeat(chunk, 45)
	if err := send(&pb.RunResponse{StandardOutput: chunk}, 1); status.Code(err) != codes.OutOfRange {
		t.Fatalf("expected gap rejection: %v", err)
	}
	for i := range 45 {
		frame := &pb.RunResponse{StandardOutput: chunk}
		for range 2 {
			if err := send(frame, uint64(i*len(chunk))); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := send(&pb.RunResponse{StandardError: []byte("live diagnostic\n")}, 0); err != nil {
		t.Fatal(err)
	}
	live, err := s.GetFrontend(controller, &pb.GetFrontendRequest{FrontendId: frontendID})
	if err != nil || live.Operations[0].OutputTail != "live diagnostic\n" || live.Operations[0].QueryResultAvailable {
		t.Fatalf("expected live stderr only: %v (%v)", live, err)
	}
	for range 2 {
		if err := send(&pb.RunResponse{Finished: true, State: succeeded, ExitCode: new(int32)}, 0); err != nil {
			t.Fatal(err)
		}
	}

	req := httptest.NewRequest(http.MethodGet, HTTPPrefix+"frontends/"+frontendID+"/commands/"+op.Id+"/query-result", nil)
	req.RemoteAddr = "127.0.0.1:8081"
	req.Header.Set("Authorization", "Bearer "+controlKey)
	response := httptest.NewRecorder()
	s.Handler().ServeHTTP(response, req)
	if response.Code != http.StatusOK || !bytes.Equal(response.Body.Bytes(), want) {
		t.Fatalf("expected %d result bytes, got %d (HTTP %d)", len(want), response.Body.Len(), response.Code)
	}

	var stdout, stderr bytes.Buffer
	var final *pb.RunResponse
	if err := s.followRun(controller, frontendID, op.Id, func(frame *pb.RunResponse) error {
		stdout.Write(frame.StandardOutput)
		stderr.Write(frame.StandardError)
		if frame.Finished {
			final = frame
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(stdout.Bytes(), want) || stderr.String() != "live diagnostic\n" ||
		final.GetState() != succeeded || final.GetExitCode() != 0 || final.GetInvocationId() != invocation {
		t.Fatalf("unexpected response stream: stdout=%d stderr=%q final=%v", stdout.Len(), stderr.String(), final)
	}
}

func TestFailedModuleGraphRetainsStdoutAndStderr(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "commands.json"), agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	agent := metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+agentKey))
	controller := metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+controlKey))
	registration := &pb.ExchangeRequest{
		IdentityKey: make([]byte, 32), SessionId: strings.Repeat("c", 32),
		Frontend: &pb.Frontend{Hostname: "workspace"},
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListFrontends(controller, nil)
	if err != nil || len(list.GetFrontends()) != 1 {
		t.Fatalf("expected registered frontend: %v (%v)", list, err)
	}
	frontendID := list.Frontends[0].Id
	op, err := s.StartCommand(controller, &pb.StartCommandRequest{
		FrontendId: frontendID, Command: &pb.Command{Command: "module-graph"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	const graph = `{"key":"<root>","name":"workspace","dependencies":[]}`
	const warning = "Results may be incomplete as 1 extension failed\n"
	exitCode := int32(2)
	for _, frame := range []*pb.RunResponse{
		{StandardOutput: []byte(graph)},
		{StandardError: []byte(warning)},
		{Finished: true, State: failed, ExitCode: &exitCode},
	} {
		frame.CommandId = op.Id
		frame.InvocationId = "23034c0f-2683-487a-ba6d-eafd3c835db2"
		frame.StdoutFormat = moduleGraphJSON
		if _, err := s.ReportRun(agent, &pb.ReportRunRequest{
			IdentityKey: registration.IdentityKey, SessionId: registration.SessionId, Response: frame,
		}); err != nil {
			t.Fatal(err)
		}
	}
	frontend, err := s.GetFrontend(controller, &pb.GetFrontendRequest{FrontendId: frontendID})
	result := findRun(frontend, op.Id)
	if err != nil || result.GetState() != failed || result.GetExitCode() != 2 ||
		!result.GetModuleGraphAvailable() || result.GetOutputTail() != warning {
		t.Fatalf("expected failed command with graph and diagnostics: %v (%v)", result, err)
	}

	req := httptest.NewRequest(http.MethodGet, HTTPPrefix+"frontends/"+frontendID+"/commands/"+op.Id+"/module-graph", nil)
	req.RemoteAddr = "127.0.0.1:8081"
	req.Header.Set("Authorization", "Bearer "+controlKey)
	response := httptest.NewRecorder()
	s.Handler().ServeHTTP(response, req)
	if response.Code != http.StatusOK || response.Body.String() != graph {
		t.Fatalf("expected retained graph: HTTP %d, %q", response.Code, response.Body.String())
	}

	// Older backends retained stdout but omitted the availability flag on exit 2.
	findRun(s.frontends[frontendID], op.Id).ModuleGraphAvailable = false
	if err := s.save(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]*pb.Frontend
	if err := json.Unmarshal(data, &saved); err != nil {
		t.Fatal(err)
	}
	if persisted := findRun(saved[frontendID], op.Id); persisted.GetState() != failed || persisted.GetModuleGraphAvailable() {
		t.Fatalf("invalid recovery fixture: %v", persisted)
	}
	if data, err := os.ReadFile(s.runOutputPath(op.Id, moduleGraphJSON, false)); err != nil || string(data) != graph {
		t.Fatalf("invalid retained stdout fixture: %q (%v)", data, err)
	}
	reopened, err := Open(s.path, agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	frontend, err = reopened.GetFrontend(controller, &pb.GetFrontendRequest{FrontendId: frontendID})
	if err != nil || !findRun(frontend, op.Id).GetModuleGraphAvailable() {
		t.Fatalf("expected earlier failed graph to be recovered: %v (%v)", frontend, err)
	}
}
