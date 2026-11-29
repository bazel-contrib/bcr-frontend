package bazelfrontend

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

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
