package bazelfrontend

import (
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

const agentKey = "agent-test-credential-12345678900"
const controlKey = "control-test-credential-12345678"

func TestFrontendLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "command-history.json")
	s, err := Open(path, agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	auth := func(key string) context.Context {
		return metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+key))
	}
	agent, controller := auth(agentKey), auth(controlKey)
	registration := &pb.ExchangeRequest{
		IdentityKey: make([]byte, 32),
		SessionId:   strings.Repeat("a", 32),
		Frontend:    &pb.Frontend{Hostname: "machine", BazelInfo: map[string]string{"release": "8.9.0"}},
	}
	if _, err := s.Exchange(controller, registration); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("control token allowed agent exchange: %v", err)
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListFrontends(controller, nil)
	if err != nil || len(list.GetFrontends()) != 1 || !list.Frontends[0].Online {
		t.Fatalf("expected one online frontend, got %v (%v)", list, err)
	}
	id := list.Frontends[0].Id
	start := &pb.StartCommandRequest{
		FrontendId: id,
		Command:    &pb.Command{StartupArgs: []string{"--batch"}, Command: "query", Args: []string{"deps(//:target, 1)"}},
	}
	if _, err := s.StartCommand(agent, start); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("agent token allowed command execution: %v", err)
	}
	op, err := s.StartCommand(controller, start)
	if err != nil || op.GetState() != queued {
		t.Fatalf("expected queued command: %v (%v)", op, err)
	}
	if _, err := s.StartCommand(controller, start); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("frontend accepted concurrent commands: %v", err)
	}
	for range 2 {
		reply, err := s.Exchange(agent, registration)
		if err != nil || reply.GetOperation().GetId() != op.Id || reply.GetOperation().GetState() != running {
			t.Fatalf("expected repeatable delivery of running command: %v (%v)", reply, err)
		}
	}
	registration.ActiveOperationId = op.Id
	const invocation = "c3c39de1-6ab7-443b-a475-ad293e2a254a"
	registration.ActiveInvocationId = invocation
	registration.ActiveOutputTail = "first output"
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	lookup := &pb.GetFrontendRequest{FrontendId: id}
	f, err := s.GetFrontend(controller, lookup)
	if err != nil || len(f.GetOperations()) != 1 {
		t.Fatalf("expected an active command: %v (%v)", f, err)
	}
	if live := f.Operations[0]; live.State != running || live.InvocationId != invocation || live.OutputTail != "first output" {
		t.Fatalf("expected active invocation and output: %v", live)
	}
	stop := &pb.CancelCommandRequest{FrontendId: id, OperationId: op.Id}
	if result, err := s.CancelCommand(controller, stop); err != nil || result.GetState() != cancelling {
		t.Fatalf("expected cancelling command: %v (%v)", result, err)
	}
	if reply, err := s.Exchange(agent, registration); err != nil || reply.GetCancelOperationId() != op.Id {
		t.Fatalf("expected agent to receive cancellation: %v (%v)", reply, err)
	}
	registration.ActiveOperationId = ""
	protobuf := []byte{0x0a, 0x00}
	registration.Completed = &pb.Operation{
		Id: op.Id, State: succeeded, InvocationId: invocation, OutputTail: "partial output",
		QueryResult: protobuf, QueryResultAvailable: true,
	}
	if _, err := s.Exchange(agent, registration); err != nil {
		t.Fatal(err)
	}
	second, err := s.StartCommand(controller, start)
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path, agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	f, err = reopened.GetFrontend(controller, lookup)
	if err != nil || f.GetOnline() || len(f.GetOperations()) != 2 {
		t.Fatalf("expected offline frontend with persisted history: %v (%v)", f, err)
	}
	if latest, previous := f.Operations[0], f.Operations[1]; latest.Id != second.Id ||
		latest.State != interrupted || previous.State != cancelled || previous.InvocationId != invocation ||
		previous.OutputTail != "partial output" || !previous.QueryResultAvailable || len(previous.QueryResult) != 0 {
		t.Fatalf("unexpected history: %v", f.Operations)
	}
	handler := reopened.Handler()
	resultPath := HTTPPrefix + "frontends/" + id + "/commands/" + op.Id + "/query-result"
	for key, want := range map[string]int{agentKey: http.StatusUnauthorized, controlKey: http.StatusOK} {
		req := httptest.NewRequest(http.MethodGet, resultPath, nil)
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+key)
		resp := httptest.NewRecorder()
		handler.ServeHTTP(resp, req)
		if resp.Code != want || want == http.StatusOK && resp.Body.String() != string(protobuf) {
			t.Fatalf("unexpected query result response: %d %q", resp.Code, resp.Body.String())
		}
	}
}

func TestFrontendControllerCORS(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "history.json"), agentKey, controlKey)
	if err != nil {
		t.Fatal(err)
	}
	origin := "https://viewer.example"
	handler := s.Handler(origin)
	req := httptest.NewRequest(http.MethodOptions, HTTPPrefix+"frontends/id/commands", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Origin", origin)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent || !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "POST") {
		t.Fatalf("controller preflight failed: %d %v", w.Code, w.Header())
	}
	req.Header.Set("Origin", "https://other.example")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("unexpected origin accepted: %d", w.Code)
	}
}
