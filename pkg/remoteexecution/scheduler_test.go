package remoteexecution

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	lro "cloud.google.com/go/longrunning/autogen/longrunningpb"
	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/remoteexecution/v1"
	"github.com/bazel-contrib/bcr-frontend/pkg/remotecache"
	re "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	rpcstatus "google.golang.org/genproto/googleapis/rpc/status"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestManagedPoolAndIrohWorker(t *testing.T) {
	ctx := context.Background()
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		AdminToken:  "admin-execution-test-token",
	}
	path := filepath.Join(t.TempDir(), "execution.sqlite")
	open := func() *Scheduler {
		t.Helper()
		s, err := Open(path, config, nil)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	defer func() { s.Close() }()
	public, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	pool := PoolConfig{ID: "linux", Instance: "builds", Platform: map[string]string{"OSFamily": "Linux"}, IrohGatewayID: fmt.Sprintf("%x", public)}
	request := func(method, path, token string, payload any, expected int) {
		t.Helper()
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, HTTPPrefix+path, bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+token)
		res := httptest.NewRecorder()
		s.Handler().ServeHTTP(res, req)
		if res.Code != expected {
			t.Fatalf("save pool: HTTP %d: %s", res.Code, res.Body)
		}
	}
	put := func(token string, expected int) {
		request(http.MethodPut, "admin/pools/linux", token, pool, expected)
	}
	put(config.ViewerToken, http.StatusUnauthorized)
	put(config.AdminToken, http.StatusConflict)
	instance := Instance{Name: "builds", DisplayName: "Build fleet"}
	request(http.MethodPut, "admin/instances", config.ViewerToken, instance, http.StatusUnauthorized)
	request(http.MethodPut, "admin/instances", config.AdminToken, instance, http.StatusNoContent)
	put(config.AdminToken, http.StatusNoContent)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	if got, err := readPoolSettings(ctx, s.db, pool.ID); err != nil || got.IrohGatewayID != pool.IrohGatewayID || got.Instance != instance.Name {
		t.Fatalf("pool persisted: %+v, %v", got, err)
	}
	peer := fmt.Sprintf("%064x", 1)
	claim := irohCredentialPrefix + ":linux:" + peer
	credential := claim + ":" + base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(claim)))
	workerCtx := context.WithValue(ctx, tokenKey{}, credential)
	workerRequest := &pb.RegisterWorkerRequest{
		WorkerId: irohWorkerPrefix + fmt.Sprintf("%064x", 2), RegistrationId: "process-1", Slots: 1, Platform: platformProto(pool.Platform),
	}
	if _, err := s.RegisterWorker(workerCtx, workerRequest); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("spoofed worker ID: %v", err)
	}
	workerRequest.WorkerId = irohWorkerPrefix + peer
	workerRequest.Platform = platformProto(map[string]string{"OSFamily": "Other"})
	if _, err := s.RegisterWorker(workerCtx, workerRequest); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("incompatible platform: %v", err)
	}
	workerRequest.Platform = platformProto(pool.Platform)
	registered, err := s.RegisterWorker(workerCtx, workerRequest)
	if err != nil || registered.GetPoolId() != pool.ID {
		t.Fatalf("register worker: %v, %v", registered, err)
	}
	summaries, err := s.listInstanceSummaries(ctx)
	if err != nil || len(summaries) != 1 || summaries[0].DisplayName != instance.DisplayName ||
		summaries[0].OnlineWorkers != 1 || len(summaries[0].Pools) != 1 || summaries[0].Pools[0].ID != pool.ID {
		t.Fatalf("unexpected instance summary: %+v, %v", summaries, err)
	}
	if _, err := s.Heartbeat(workerCtx, &pb.HeartbeatRequest{SessionId: registered.SessionId}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Heartbeat(workerCtx, &pb.HeartbeatRequest{SessionId: registered.SessionId, Draining: true}); err != nil {
		t.Fatal(err)
	}
	worker, err := s.GetWorker(ctx, &pb.GetWorkerRequest{PoolId: pool.ID, WorkerId: workerRequest.WorkerId})
	if err != nil || worker.GetWorker().GetState() != pb.WorkerState_WORKER_STATE_OFFLINE {
		t.Fatalf("drained worker should already be offline: %v, %v", worker, err)
	}
	workerRequest.RegistrationId = "process-2"
	registered, err = s.RegisterWorker(workerCtx, workerRequest)
	if err != nil || registered.GetSessionId() == "" {
		t.Fatalf("register worker again: %v, %v", registered, err)
	}
	pool.RevokedWorkers = []string{workerRequest.WorkerId}
	put(config.AdminToken, http.StatusNoContent)
	if _, err := s.Heartbeat(workerCtx, &pb.HeartbeatRequest{SessionId: registered.SessionId}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("revoked worker heartbeat: %v", err)
	}
	if _, err := s.RegisterWorker(workerCtx, workerRequest); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("revoked worker registration: %v", err)
	}
}

func TestMigrateInstanceRecordsFromVersionTwo(t *testing.T) {
	path := filepath.Join(t.TempDir(), "execution.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(schema + `CREATE TABLE pool_settings (
		id TEXT PRIMARY KEY REFERENCES pools(id), data BLOB NOT NULL, legacy_order INTEGER
	); PRAGMA user_version = 2;`); err != nil {
		t.Fatal(err)
	}
	for _, spec := range []PoolConfig{
		{ID: "linux", Instance: "ci/linux"},
		{ID: "linux-secondary", Instance: "ci/linux"},
		{ID: "default"},
	} {
		snapshot, err := proto.Marshal(&pb.Pool{PoolId: spec.ID, InstanceName: spec.Instance})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("INSERT INTO pools VALUES (?, ?)", spec.ID, snapshot); err != nil {
			t.Fatal(err)
		}
		settings, err := json.Marshal(spec)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("INSERT INTO pool_settings VALUES (?, ?, NULL)", spec.ID, settings); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		AdminToken:  "admin-execution-test-token",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	summaries, err := s.listInstanceSummaries(ctx)
	if err != nil || len(summaries) != 2 || summaries[0].Name != "" ||
		len(summaries[0].Pools) != 1 || summaries[1].Name != "ci/linux" || len(summaries[1].Pools) != 2 {
		t.Fatalf("unexpected migrated instances: %+v, %v", summaries, err)
	}
	pool, err := selectPool(ctx, s.db, "ci/linux", nil)
	if err != nil || pool.ID != "linux" {
		t.Fatalf("routing order changed during migration: %+v, %v", pool, err)
	}
}

func TestSchedulerStatusAndReadiness(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	cache, err := remotecache.NewFileCache(cacheDir)
	if err != nil {
		t.Fatal(err)
	}
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		Pools:       []PoolConfig{{ID: "linux"}},
	}
	s, err := Open(filepath.Join(dir, "execution.sqlite"), config, cache)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	handler := s.Handler()
	get := func(path, token string, code int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, HTTPPrefix+path, nil)
		req.RemoteAddr = "127.0.0.1:12345"
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != code {
			t.Fatalf("%s: got HTTP %d, want %d: %s", path, res.Code, code, res.Body)
		}
		return res
	}
	get("status", "", http.StatusUnauthorized)
	get("readyz", "", http.StatusServiceUnavailable)
	if err := s.Sweep(context.Background()); err != nil {
		t.Fatal(err)
	}
	get("readyz", "", http.StatusNoContent)
	var snapshot schedulerStatus
	res := get("status", config.ViewerToken, http.StatusOK)
	if err := json.Unmarshal(res.Body.Bytes(), &snapshot); err != nil {
		t.Fatal(err)
	}
	if !snapshot.Ready || snapshot.LastSweepSuccess == nil || len(snapshot.Pools) != 1 || snapshot.Pools[0].ID != "linux" {
		t.Fatalf("unexpected scheduler snapshot: %+v", snapshot)
	}
	if err := os.Remove(cacheDir); err != nil {
		t.Fatal(err)
	}
	get("readyz", "", http.StatusServiceUnavailable)
}

func startExecutionTestServer(t *testing.T, s *Scheduler) (*grpc.Server, *grpc.ClientConn) {
	t.Helper()
	listener := bufconn.Listen(2 << 20)
	server := remotecache.NewServer(s, nil, nil, s.ServerOptions()...)
	s.RegisterREAPI(server)
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	conn, err := grpc.NewClient("passthrough:///remote-execution",
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return server, conn
}

func TestSchedulerLeaseAndCache(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	dir := t.TempDir()
	cache, err := remotecache.NewFileCache(filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		Pools:       []PoolConfig{{ID: "linux", Instance: "builds", Platform: map[string]string{"OSFamily": "Linux"}}},
		Workers:     map[string]WorkerConfig{"worker": {Pool: "linux", Token: "worker-execution-test-token"}},
	}
	dbPath := filepath.Join(dir, "execution.sqlite")
	s, err := Open(dbPath, config, cache)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s.Close() }()
	server, conn := startExecutionTestServer(t, s)
	defer server.Stop()
	client := re.NewExecutionClient(conn)
	if _, err := re.NewCapabilitiesClient(conn).GetCapabilities(ctx, &re.GetCapabilitiesRequest{InstanceName: "builds"}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("unauthenticated capabilities: %v", err)
	}
	metadataBytes, _ := proto.Marshal(&re.RequestMetadata{ToolInvocationId: "test-invocation"})
	clientCtx := metadata.NewOutgoingContext(ctx, metadata.Pairs("authorization", "Bearer "+config.ClientToken,
		"build.bazel.remote.execution.v2.requestmetadata-bin", string(metadataBytes)))
	capabilities, err := re.NewCapabilitiesClient(conn).GetCapabilities(clientCtx, &re.GetCapabilitiesRequest{InstanceName: "builds"})
	if err != nil || !capabilities.GetExecutionCapabilities().GetExecEnabled() {
		t.Fatalf("get execution capabilities: %v, %v", capabilities, err)
	}
	handler := s.Handler("https://frontend.example")
	rpc := func(method string, request, result proto.Message) {
		t.Helper()
		data, err := proto.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, HTTPPrefix+"worker/"+method, bytes.NewReader(data))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+config.Workers["worker"].Token)
		req.Header.Set("Content-Type", "application/protobuf")
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != http.StatusOK {
			t.Fatalf("%s: HTTP %d: %s", method, res.Code, res.Body)
		}
		if err := proto.Unmarshal(res.Body.Bytes(), result); err != nil {
			t.Fatal(err)
		}
	}
	registration := &pb.RegisterWorkerResponse{}
	rpc("register", &pb.RegisterWorkerRequest{
		WorkerId: "worker", RegistrationId: "process-1", Slots: 1,
		Platform: platformProto(config.Pools[0].Platform),
	}, registration)
	add := func(message proto.Message) *re.Digest {
		t.Helper()
		data, err := proto.Marshal(message)
		if err != nil {
			t.Fatal(err)
		}
		digest := &re.Digest{Hash: fmt.Sprintf("%x", sha256.Sum256(data)), SizeBytes: int64(len(data))}
		resp, err := cache.BatchUpdateBlobs(ctx, &re.BatchUpdateBlobsRequest{InstanceName: "builds", Requests: []*re.BatchUpdateBlobsRequest_Request{{Digest: digest, Data: data}}})
		if err != nil || resp.GetResponses()[0].GetStatus().GetCode() != 0 {
			t.Fatalf("upload: %v, %v", resp, err)
		}
		return digest
	}
	command := add(&re.Command{
		Arguments: []string{"example", "--test"}, WorkingDirectory: "src", OutputPaths: []string{"out"},
		EnvironmentVariables: []*re.Command_EnvironmentVariable{{Name: "EXAMPLE", Value: "do-not-include"}},
		Platform:             platformProto(config.Pools[0].Platform),
	})
	action := add(&re.Action{CommandDigest: command, InputRootDigest: add(&re.Directory{})})
	first, err := client.Execute(clientCtx, &re.ExecuteRequest{InstanceName: "builds", ActionDigest: action})
	if err != nil {
		t.Fatal(err)
	}
	initial, err := first.Recv()
	if err != nil || initial.GetDone() {
		t.Fatalf("Execute: %v, %v", initial, err)
	}
	leaseRequest := &pb.LeaseWorkRequest{SessionId: registration.SessionId, RequestId: "poll-1"}
	work, retry := new(pb.LeaseWorkResponse), new(pb.LeaseWorkResponse)
	rpc("lease", leaseRequest, work)
	rpc("lease", leaseRequest, retry)
	if !proto.Equal(work, retry) || work.GetOffer().GetOperationName() != initial.Name {
		t.Fatalf("unexpected leases %v, %v", work, retry)
	}
	id := work.Offer.LeaseId
	rpc("acknowledge", &pb.AcknowledgeLeaseRequest{SessionId: registration.SessionId, LeaseId: id}, new(pb.AcknowledgeLeaseResponse))
	rpc("heartbeat", &pb.HeartbeatRequest{SessionId: registration.SessionId, ActiveLeaseIds: []string{id}}, new(pb.HeartbeatResponse))
	output := bytes.Repeat([]byte("worker output\n"), 12_000)
	digest := &re.Digest{Hash: fmt.Sprintf("%x", sha256.Sum256(output)), SizeBytes: int64(len(output))}
	path := fmt.Sprintf("%sworker/%s/%s/blobs/%s/%d", HTTPPrefix, registration.SessionId, id, digest.Hash, digest.SizeBytes)
	for _, method := range []string{http.MethodPut, http.MethodGet} {
		var body io.Reader
		if method == http.MethodPut {
			body = bytes.NewReader(output)
		}
		req := httptest.NewRequestWithContext(ctx, method, path, body)
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+config.Workers["worker"].Token)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if method == http.MethodPut && res.Code != http.StatusNoContent ||
			method == http.MethodGet && (res.Code != http.StatusOK || !bytes.Equal(res.Body.Bytes(), output)) {
			t.Fatalf("%s blob: %d %q", method, res.Code, res.Body)
		}
	}
	// CAS already holds this blob. Exercise requests that would be cut short
	// by its early ByteStream response while an HTTP client is still sending.
	for _, duplicate := range []struct {
		name    string
		payload []byte
		code    int
	}{
		{name: "exact", payload: output, code: http.StatusNoContent},
		{name: "short", payload: output[:len(output)-1], code: http.StatusBadRequest},
		{name: "long", payload: append(bytes.Clone(output), 1), code: http.StatusBadRequest},
	} {
		reader := bytes.NewReader(duplicate.payload)
		req := httptest.NewRequestWithContext(ctx, http.MethodPut, path, reader)
		req.ContentLength = -1
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+config.Workers["worker"].Token)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != duplicate.code || reader.Len() != 0 {
			t.Fatalf("duplicate %s upload: got status %d and %d unread bytes", duplicate.name, res.Code, reader.Len())
		}
	}
	metrics := &pb.WorkerActionMetrics{
		InputFetchMillis: 12, ExecutionMillis: 35, OutputUploadMillis: 5,
		InputBytes: proto.Uint64(100), OutputBytes: proto.Uint64(0), CachedInputBytes: proto.Uint64(50),
	}
	finish := &pb.CompleteLeaseRequest{SessionId: registration.SessionId, LeaseId: id,
		Outcome: &pb.CompleteLeaseRequest_Result{Result: &pb.WorkerExecutionResult{
			ExecutionStatus: &rpcstatus.Status{}, ActionResult: &re.ActionResult{StdoutDigest: digest}, Metrics: metrics,
		}},
	}
	rpc("complete", finish, new(pb.CompleteLeaseResponse))
	rpc("complete", finish, new(pb.CompleteLeaseResponse))
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, HTTPPrefix+"invocations/test-invocation/actions?page_size=1", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+config.ViewerToken)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	actions := new(pb.ListOperationsResponse)
	if err := protojson.Unmarshal(res.Body.Bytes(), actions); res.Code != http.StatusOK || err != nil {
		t.Fatalf("list invocation actions: %d %s (%v)", res.Code, res.Body.String(), err)
	}
	if len(actions.Operations) != 1 || actions.Operations[0].OperationName != initial.Name ||
		!proto.Equal(actions.Operations[0].WorkerMetrics, metrics) {
		t.Fatalf("list invocation actions: %v", actions)
	}
	other, err := s.ListInvocationActions(ctx, &pb.ListInvocationActionsRequest{InvocationId: "unrelated"})
	if err != nil || len(other.GetOperations()) != 0 {
		t.Fatalf("unrelated invocation returned actions: %v (%v)", other, err)
	}
	var fromBeginning uint64
	replay, err := s.readTimeline(ctx, "linux", &fromBeginning)
	if err != nil {
		t.Fatal(err)
	}
	var transitions []pb.OperationState
	for _, data := range replay.Events {
		var event pb.ActivityEvent
		if err := protojson.Unmarshal(data, &event); err != nil {
			t.Fatal(err)
		}
		if op := event.GetOperation(); op.GetOperationName() == initial.Name {
			transitions = append(transitions, op.GetState())
		}
	}
	if want := []pb.OperationState{queued, leased, running, completed}; !slices.Equal(transitions, want) {
		t.Fatalf("scheduler timeline transitions = %v, want %v", transitions, want)
	}

	reconnected, err := client.WaitExecution(clientCtx, &re.WaitExecutionRequest{Name: initial.Name})
	if err != nil {
		t.Fatal(err)
	}
	final, err := reconnected.Recv()
	if err != nil || !final.GetDone() {
		t.Fatalf("WaitExecution: %v, %v", final, err)
	}
	cached, err := client.Execute(clientCtx, &re.ExecuteRequest{InstanceName: "builds", ActionDigest: action})
	if err != nil {
		t.Fatal(err)
	}
	final, err = cached.Recv()
	var result re.ExecuteResponse
	if err != nil || !final.GetDone() || final.GetResponse().UnmarshalTo(&result) != nil || !result.CachedResult {
		t.Fatalf("expected cached result: %v, %v", final, err)
	}
	operations := lro.NewOperationsClient(conn)
	if op, err := operations.GetOperation(clientCtx, &lro.GetOperationRequest{Name: initial.Name}); err != nil || !op.GetDone() {
		t.Fatalf("GetOperation: %v, %v", op, err)
	}
	detailPath := HTTPPrefix + "pools/linux/" + initial.Name
	for _, test := range []struct {
		path, token string
		code        int
	}{
		{detailPath, "", http.StatusUnauthorized},
		{HTTPPrefix + "pools/other/" + initial.Name, config.ViewerToken, http.StatusNotFound},
		{detailPath, config.ViewerToken, http.StatusOK},
	} {
		request := httptest.NewRequestWithContext(ctx, http.MethodGet, test.path, nil)
		request.RemoteAddr = "127.0.0.1:12345"
		request.Header.Set("Authorization", "Bearer "+test.token)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != test.code {
			t.Fatalf("operation detail: HTTP %d, want %d: %s", response.Code, test.code, response.Body)
		}
		if test.code != http.StatusOK {
			continue
		}
		for _, want := range []string{initial.Name, "test-invocation", "workingDirectory", "--test", "attemptNumber", digest.Hash} {
			if !bytes.Contains(response.Body.Bytes(), []byte(want)) {
				t.Errorf("operation detail missing %q: %s", want, response.Body)
			}
		}
		if bytes.Contains(response.Body.Bytes(), []byte("do-not-include")) || bytes.Contains(response.Body.Bytes(), output) {
			t.Fatal("operation detail included environment values or output contents")
		}
	}
	history, err := s.ListWorkerAttempts(ctx, &pb.ListWorkerAttemptsRequest{PoolId: "linux", WorkerId: "worker"})
	if err != nil || len(history.GetAttempts()) != 1 || history.Attempts[0].InvocationId != "test-invocation" {
		t.Fatalf("worker history: %v, %v", history, err)
	}
	t.Run("disconnect cancels queued and running work after a reconnect window", func(t *testing.T) {
		open := func() (string, context.CancelFunc) {
			t.Helper()
			streamCtx, stop := context.WithCancel(clientCtx)
			t.Cleanup(stop)
			stream, err := client.Execute(streamCtx, &re.ExecuteRequest{InstanceName: "builds", ActionDigest: action, SkipCacheLookup: true})
			if err != nil {
				t.Fatal(err)
			}
			op, err := stream.Recv()
			if err != nil || op.GetDone() {
				t.Fatalf("execute: %v, %v", op, err)
			}
			return op.GetName(), stop
		}
		waitForStreams := func(name string, want int) sql.NullInt64 {
			t.Helper()
			for {
				var count int
				var deadline sql.NullInt64
				if err := s.db.QueryRowContext(ctx, "SELECT client_streams, cancel_after FROM operations WHERE name=?", name).
					Scan(&count, &deadline); err != nil {
					t.Fatal(err)
				}
				if count == want {
					return deadline
				}
				if err := pause(ctx, 5*time.Millisecond); err != nil {
					t.Fatalf("stream count for %s: got %d, want %d (%v)", name, count, want, err)
				}
			}
		}
		runningName, disconnectRunning := open()
		work := new(pb.LeaseWorkResponse)
		rpc("lease", &pb.LeaseWorkRequest{SessionId: registration.SessionId, RequestId: "poll-disconnect"}, work)
		leaseID := work.GetOffer().GetLeaseId()
		rpc("acknowledge", &pb.AcknowledgeLeaseRequest{SessionId: registration.SessionId, LeaseId: leaseID}, new(pb.AcknowledgeLeaseResponse))
		queuedName, disconnectQueued := open()
		attach := func() context.CancelFunc {
			t.Helper()
			waitCtx, stop := context.WithCancel(clientCtx)
			t.Cleanup(stop)
			stream, err := client.WaitExecution(waitCtx, &re.WaitExecutionRequest{Name: queuedName})
			if err != nil {
				t.Fatal(err)
			}
			op, err := stream.Recv()
			if err != nil || op.GetDone() {
				t.Fatalf("reattach: %v, %v", op, err)
			}
			return stop
		}
		disconnectWaiter := attach()
		disconnectQueued()
		if waitForStreams(queuedName, 1).Valid {
			t.Fatal("operation with a waiter became eligible for cancellation")
		}
		disconnectWaiter()
		if deadline := waitForStreams(queuedName, 0); !deadline.Valid || deadline.Int64 <= time.Now().UnixNano() {
			t.Fatalf("queued action has no reconnect window: %v", deadline)
		}
		disconnectWaiter = attach()
		if waitForStreams(queuedName, 1).Valid {
			t.Fatal("reattaching did not clear the cancellation deadline")
		}
		disconnectWaiter()
		disconnectRunning()
		for _, name := range []string{queuedName, runningName} {
			if !waitForStreams(name, 0).Valid {
				t.Fatalf("missing cancellation deadline for %s", name)
			}
		}
		if err := s.Sweep(ctx); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{queuedName, runningName} {
			got, err := operations.GetOperation(clientCtx, &lro.GetOperationRequest{Name: name})
			if err != nil || got.GetDone() {
				t.Fatalf("operation cancelled during reconnect window: %v, %v", got, err)
			}
		}
		// Advance the persisted deadlines without sleeping for the reconnect window.
		if _, err := s.db.ExecContext(ctx, "UPDATE operations SET cancel_after=1 WHERE name IN (?, ?)", queuedName, runningName); err != nil {
			t.Fatal(err)
		}
		if err := s.Sweep(ctx); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{queuedName, runningName} {
			got, err := operations.GetOperation(clientCtx, &lro.GetOperationRequest{Name: name})
			result := new(re.ExecuteResponse)
			if err != nil || !got.GetDone() || got.GetResponse() == nil ||
				got.GetResponse().UnmarshalTo(result) != nil || result.GetStatus().GetCode() != int32(codes.Canceled) {
				t.Fatalf("operation %s was not cancelled: %v, %v", name, got, err)
			}
		}
		heartbeat := new(pb.HeartbeatResponse)
		rpc("heartbeat", &pb.HeartbeatRequest{SessionId: registration.SessionId, ActiveLeaseIds: []string{leaseID}}, heartbeat)
		if len(heartbeat.GetLeases()) != 1 || heartbeat.GetLeases()[0].GetRevoke() != pb.LeaseRevocationReason_LEASE_REVOCATION_REASON_CANCELLED {
			t.Fatalf("cancelled work lease was not revoked: %v", heartbeat)
		}
	})
	uncached, err := client.Execute(clientCtx, &re.ExecuteRequest{InstanceName: "builds", ActionDigest: action, SkipCacheLookup: true})
	if err != nil {
		t.Fatal(err)
	}
	recovery, err := uncached.Recv()
	if err != nil || recovery.GetDone() {
		t.Fatalf("queue restart fixture: %v, %v", recovery, err)
	}
	active := new(pb.LeaseWorkResponse)
	rpc("lease", &pb.LeaseWorkRequest{SessionId: registration.SessionId, RequestId: "poll-before-restart"}, active)
	rpc("acknowledge", &pb.AcknowledgeLeaseRequest{SessionId: registration.SessionId, LeaseId: active.GetOffer().GetLeaseId()}, new(pb.AcknowledgeLeaseResponse))

	conn.Close()
	server.GracefulStop()
	// Recreate the previous schema so the restart exercises historical indexing.
	if _, err := s.db.ExecContext(ctx, `DROP INDEX operations_invocation;
		ALTER TABLE operations DROP COLUMN invocation_id; PRAGMA user_version = 5;`); err != nil {
		t.Fatal(err)
	}

	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dbPath, config, cache)
	if err != nil {
		t.Fatal(err)
	}
	retained, err := s.ListInvocationActions(ctx, &pb.ListInvocationActionsRequest{InvocationId: "test-invocation"})
	if err != nil || !slices.ContainsFunc(retained.GetOperations(), func(op *pb.ExecutionOperation) bool {
		return op.OperationName == initial.Name && proto.Equal(op.WorkerMetrics, metrics)
	}) {
		t.Fatalf("historical invocation actions were not indexed: %v (%v)", retained, err)
	}

	worker, err := s.GetWorker(ctx, &pb.GetWorkerRequest{PoolId: "linux", WorkerId: "worker"})
	if err != nil || worker.GetWorker().GetState() != pb.WorkerState_WORKER_STATE_OFFLINE {
		t.Fatalf("worker after restart: %v, %v", worker, err)
	}
	previous := active.GetOffer().GetLeaseId()
	workerCtx := context.WithValue(ctx, tokenKey{}, config.Workers["worker"].Token)
	if _, err := s.AcknowledgeLease(workerCtx, &pb.AcknowledgeLeaseRequest{SessionId: registration.SessionId, LeaseId: previous}); status.Code(err) != codes.FailedPrecondition {
		t.Fatalf("old session remained current: %v", err)
	}
	registered, err := s.RegisterWorker(workerCtx, &pb.RegisterWorkerRequest{
		WorkerId: "worker", RegistrationId: "process-2", Slots: 1, Platform: platformProto(config.Pools[0].Platform),
	})
	if err != nil {
		t.Fatal(err)
	}
	leaseCtx, stopLease := context.WithTimeout(workerCtx, 100*time.Millisecond)
	defer stopLease()
	detached, err := s.LeaseWork(leaseCtx, &pb.LeaseWorkRequest{SessionId: registered.SessionId, RequestId: "poll-before-reattach"})
	if status.Code(err) != codes.DeadlineExceeded || detached.GetOffer() != nil {
		t.Fatalf("unwatched operation was eligible for a new lease: %v, %v", detached, err)
	}
	newServer, newConn := startExecutionTestServer(t, s)
	defer newServer.Stop()
	recovered, err := re.NewExecutionClient(newConn).WaitExecution(clientCtx, &re.WaitExecutionRequest{Name: recovery.Name})
	if err != nil {
		t.Fatal(err)
	}
	if op, err := recovered.Recv(); err != nil || op.GetDone() {
		t.Fatalf("resume after scheduler restart: %v, %v", op, err)
	}
	reissued, err := s.LeaseWork(workerCtx, &pb.LeaseWorkRequest{SessionId: registered.SessionId, RequestId: "poll-after-restart"})
	if err != nil || reissued.GetOffer().GetOperationName() != recovery.Name || reissued.GetOffer().GetLeaseId() == previous {
		t.Fatalf("expected a new lease for the recovered operation: %v, %v", reissued, err)
	}
	events, err := readEvents(ctx, s.db, "linux", "worker", 0)
	if err != nil || len(events) == 0 {
		t.Fatalf("expected retained worker events: %v, %v", events, err)
	}

}

func TestPoolTimelineReplaysEveryOperationTransition(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "execution.sqlite"), Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		Pools:       []PoolConfig{{ID: "linux"}, {ID: "other"}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	initial, err := s.readTimeline(ctx, "linux", nil)
	if err != nil || !initial.Snapshot || initial.Cursor != "0" {
		t.Fatalf("initial timeline: %+v, %v", initial, err)
	}
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		for _, state := range []pb.OperationState{queued, leased, running, completed} {
			for _, pool := range []string{"linux", "other"} {
				if err := operationEvent(ctx, tx, &pb.ExecutionOperation{
					PoolId: pool, OperationName: "operations/test", State: state,
				}, "worker"); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var after uint64
	replay, err := s.readTimeline(ctx, "linux", &after)
	if err != nil || replay.Snapshot || replay.Cursor != "8" || len(replay.Events) != 4 {
		t.Fatalf("timeline replay: %+v, %v", replay, err)
	}
	for index, expected := range []pb.OperationState{queued, leased, running, completed} {
		var event pb.ActivityEvent
		if err := protojson.Unmarshal(replay.Events[index], &event); err != nil {
			t.Fatal(err)
		}
		if event.GetOperation().GetState() != expected || event.Sequence != uint64(2*index+1) {
			t.Fatalf("event %d: %v", index, &event)
		}
	}
	after = 9
	reset, err := s.readTimeline(ctx, "linux", &after)
	if err != nil || !reset.Snapshot || reset.Cursor != "8" {
		t.Fatalf("invalid cursor did not get a new snapshot: %+v, %v", reset, err)
	}
}

func TestBrowserWorkerPreflight(t *testing.T) {
	const origin = "https://worker.example"
	handler := HTTPAccess(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("preflight reached the worker handler: %s", r.URL.Path)
	}), origin)
	for _, test := range []struct {
		name   string
		origin string
		path   string
		status int
	}{
		{"worker RPC", origin, "worker/register", http.StatusNoContent},
		{"CAS upload", origin, "worker/session/lease/blobs/hash/1", http.StatusNoContent},
		{"other origin", "https://other.example", "worker/register", http.StatusForbidden},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodOptions, "https://scheduler.example"+HTTPPrefix+test.path, nil)
			request.Header.Set("Origin", test.origin)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != test.status {
				t.Fatalf("got status %d, want %d", response.Code, test.status)
			}
			if test.status == http.StatusNoContent {
				headers := response.Result().Header
				if headers.Get("Access-Control-Allow-Origin") != origin ||
					headers.Get("Access-Control-Allow-Methods") != "GET, POST, PUT, OPTIONS" ||
					headers.Get("Access-Control-Allow-Headers") != "Authorization, Content-Type" {
					t.Fatalf("unexpected preflight headers: %v", headers)
				}
			}
		})
	}
}

func TestManagedBrowserPool(t *testing.T) {
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		AdminToken:  "admin-execution-test-token",
	}
	dir := t.TempDir()
	cache, err := remotecache.NewFileCache(filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(filepath.Join(dir, "execution.sqlite"), config, cache)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	handler := s.Handler()
	call := func(method, path, token, body string, want int) []byte {
		t.Helper()
		req := httptest.NewRequest(method, "https://scheduler.example"+HTTPPrefix+path, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+token)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("%s %s: HTTP %d, want %d: %s", method, path, res.Code, want, res.Body)
		}
		return res.Body.Bytes()
	}
	const settings = `{"id":"browser-01","name":"Browser pool"}`
	call("POST", "admin/browser-pools", config.ViewerToken, settings, 401)
	call("POST", "admin/browser-pools", config.AdminToken, settings, 201)
	call("POST", "admin/browser-pools", config.AdminToken, settings, 409)
	call("GET", "admin/browser-pools/browser-01/invite", config.ViewerToken, "", 401)
	var invite map[string]string
	if err := json.Unmarshal(call("GET", "admin/browser-pools/browser-01/invite", config.AdminToken, "", 200), &invite); err != nil {
		t.Fatal(err)
	}
	call("POST", "worker/browser-enroll/browser-01", config.ViewerToken, "", 401)
	var worker, second map[string]string
	for _, result := range []*map[string]string{&worker, &second} {
		if err := json.Unmarshal(call("POST", "worker/browser-enroll/browser-01", invite["invite"], "", 200), result); err != nil {
			t.Fatal(err)
		}
	}
	if worker["workerId"] == second["workerId"] || worker["token"] == invite["invite"] {
		t.Fatal("enrollment did not issue distinct worker credentials")
	}
	platform := `{"properties":[{"name":"OSFamily","value":"Linux"},{"name":"Arch","value":"arm64"},{"name":"workerRuntime","value":"browser"}]}`
	registration := fmt.Sprintf(`{"workerId":%q,"registrationId":"tab","slots":1,"platform":%s}`, worker["workerId"], platform)
	call("POST", "worker/register", second["token"], registration, 401)
	claim := "browser-v1:browser-01:" + worker["workerId"]
	call("POST", "worker/register", claim+":"+workerSignature([]byte(invite["invite"]), claim), registration, 401)
	var registered pb.RegisterWorkerResponse
	if err := protojson.Unmarshal(call("POST", "worker/register", worker["token"], registration, 200), &registered); err != nil {
		t.Fatal(err)
	}
	if registered.PoolId != "browser-01" || registered.SessionId == "" {
		t.Fatalf("unexpected registration: %v", &registered)
	}
	call("PUT", "admin/pools/native", config.AdminToken, `{"id":"native","instance":"browser-01"}`, 409)
	ctx := context.Background()
	pool, err := readPoolSettings(ctx, s.db, "browser-01")
	if err != nil || !pool.Browser || pool.Instance != "browser-01" {
		t.Fatalf("unexpected instance: %+v, %v", pool, err)
	}
	clientCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	_, conn := startExecutionTestServer(t, s)
	clientCtx = metadata.NewOutgoingContext(clientCtx, metadata.Pairs("authorization", "Bearer "+config.ClientToken))
	add := func(data []byte) *re.Digest {
		t.Helper()
		digest := &re.Digest{Hash: fmt.Sprintf("%x", sha256.Sum256(data)), SizeBytes: int64(len(data))}
		result, err := cache.BatchUpdateBlobs(clientCtx, &re.BatchUpdateBlobsRequest{
			InstanceName: pool.Instance,
			Requests:     []*re.BatchUpdateBlobsRequest_Request{{Digest: digest, Data: data}},
		})
		if err != nil || len(result.GetResponses()) != 1 || result.Responses[0].GetStatus().GetCode() != 0 {
			t.Fatalf("store tree example: %v, %v", result, err)
		}
		return digest
	}
	encode := func(message proto.Message) []byte {
		t.Helper()
		data, err := proto.Marshal(message)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	content := []byte("browser action input")
	leaf := add(content)
	unrelated := add([]byte("stored with same instance outside this action"))
	child := encode(&re.Directory{Files: []*re.FileNode{{Name: "file", Digest: leaf}}})
	root := encode(&re.Directory{Directories: []*re.DirectoryNode{{Name: "child", Digest: add(child)}}})
	action := add(encode(&re.Action{
		CommandDigest:   add(encode(&re.Command{Arguments: []string{"./child/file"}})),
		InputRootDigest: add(root),
	}))
	executing, err := re.NewExecutionClient(conn).Execute(clientCtx, &re.ExecuteRequest{
		InstanceName: pool.Instance, ActionDigest: action,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executing.Recv(); err != nil {
		t.Fatal(err)
	}
	var offer pb.LeaseWorkResponse
	err = protojson.Unmarshal(call("POST", "worker/lease", worker["token"],
		fmt.Sprintf(`{"sessionId":%q,"requestId":"tree"}`, registered.SessionId), 200), &offer)
	if err != nil || offer.GetOffer() == nil {
		t.Fatalf("lease tree example: %v, %v", &offer, err)
	}
	leaseID := offer.GetOffer().GetLeaseId()
	prefix := fmt.Sprintf("worker/%s/%s/", registered.SessionId, leaseID)
	treePath := prefix + "input-tree"
	call("GET", treePath, worker["token"], "", 409)
	lease := fmt.Sprintf(`{"sessionId":%q,"leaseId":%q}`, registered.SessionId, leaseID)
	call("POST", "worker/acknowledge", worker["token"], lease, 200)
	call("GET", treePath, second["token"], "", 401)
	path := func(digest *re.Digest) string {
		return fmt.Sprintf("%sblobs/%s/%d", prefix, digest.Hash, digest.SizeBytes)
	}
	call("GET", path(leaf), worker["token"], "", 403)
	wantTree := binary.BigEndian.AppendUint32(nil, uint32(len(root)))
	wantTree = append(wantTree, root...)
	wantTree = binary.BigEndian.AppendUint32(wantTree, uint32(len(child)))
	wantTree = append(wantTree, child...)
	gotTree := call("GET", treePath, worker["token"], "", 200)
	if !bytes.Equal(gotTree, wantTree) {
		t.Fatalf("tree response differs from the original CAS directories")
	}
	if data := call("GET", path(leaf), worker["token"], "", 200); !bytes.Equal(data, content) {
		t.Fatalf("declared input differs from the original CAS file")
	}
	call("GET", path(unrelated), worker["token"], "", 403)
	report := fmt.Sprintf(`{"sessionId":%q,"leaseId":%q,"result":{"actionResult":{},"executionStatus":{}}}`, registered.SessionId, leaseID)
	call("POST", "worker/complete", worker["token"], report, 200)
	call("GET", treePath, worker["token"], "", 409)

}

func TestHTTPWorkerPoolEnrollment(t *testing.T) {
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		AdminToken:  "admin-execution-test-token",
	}
	dir := t.TempDir()
	cache, err := remotecache.NewFileCache(filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "execution.sqlite")
	s, err := Open(db, config, cache)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s.Close() }()
	call := func(method, path, token, body string, want int) map[string]string {
		t.Helper()
		req := httptest.NewRequest(method, "https://scheduler.example"+HTTPPrefix+path, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+token)
		res := httptest.NewRecorder()
		s.Handler().ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("%s %s: HTTP %d, want %d: %s", method, path, res.Code, want, res.Body)
		}
		var data map[string]string
		if want == 200 {
			if err := json.Unmarshal(res.Body.Bytes(), &data); err != nil {
				t.Fatal(err)
			}
		}
		return data
	}
	const enrollment = "admin/pools/native/worker-enrollment"
	const enroll = "worker/enroll/native"
	const nativePool = `{"id":"native","name":"Native","instance":"builds","platform":{}}`
	call("PUT", "admin/instances", config.AdminToken, `{"name":"builds"}`, 204)
	call("POST", "admin/pools", config.AdminToken, nativePool, 204)
	call("POST", "admin/pools", config.AdminToken, `{"id":"other","name":"Other","instance":"builds","platform":{}}`, 204)
	call("POST", "admin/browser-pools", config.AdminToken, `{"id":"browser-01","name":"Browser"}`, 201)
	call("POST", "admin/pools/browser-01/worker-enrollment", config.AdminToken, "", 409)
	call("POST", enrollment, config.ViewerToken, "", 401)

	// Recreate a version 6 database with the invocation index and no enrollment table.
	if _, err := s.db.Exec(`DROP TABLE http_worker_enrollment;`); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(db, config, cache)
	if err != nil {
		t.Fatal(err)
	}

	key := call("POST", enrollment, config.AdminToken, "", 200)["key"]
	if len(key) < 32 || key != call("POST", enrollment, config.AdminToken, "", 200)["key"] {
		t.Fatal("expected a reusable enrollment key")
	}
	call("POST", "admin/pools/other/worker-enrollment", config.AdminToken, "", 200)
	call("POST", "worker/enroll/other", key, "", 401)
	first := call("POST", enroll, key, "", 200)
	second := call("POST", enroll, key, "", 200)
	if first["workerId"] == second["workerId"] || first["token"] == second["token"] {
		t.Fatal("enrolled workers must have separate identities and credentials")
	}
	register := func(id, key string, want int) {
		t.Helper()
		body := fmt.Sprintf(`{"workerId":%q,"registrationId":"registration","slots":1}`, id)
		data := call("POST", "worker/register", key, body, want)
		if want == 200 && (data["poolId"] != "native" || data["sessionId"] == "") {
			t.Fatal("worker did not register in the original pool")
		}
	}
	register(first["workerId"], first["token"], 200)
	register(first["workerId"], key, 401)
	register(first["workerId"], second["token"], 401)
	rotated := call("PUT", enrollment, config.AdminToken, "", 200)["key"]
	if rotated == key {
		t.Fatal("rotation did not replace the enrollment key")
	}
	call("POST", enroll, key, "", 401)
	call("POST", enroll, rotated, "", 200)

	// Early enrollment builds reported version 6 without the invocation index.
	if _, err := s.db.Exec(`DROP INDEX operations_invocation; ALTER TABLE operations DROP COLUMN invocation_id;`); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(db, config, cache)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListInvocationActions(context.Background(), &pb.ListInvocationActionsRequest{InvocationId: "check-migration"}); err != nil {
		t.Fatalf("invocation index migration: %v", err)
	}
	register(first["workerId"], first["token"], 200)
	register(second["workerId"], second["token"], 200)
	if key := call("POST", enrollment, config.AdminToken, "", 200)["key"]; key != rotated {
		t.Fatal("the pool enrollment key did not survive a scheduler restart")
	}
	revoked := strings.TrimSuffix(nativePool, "}") + fmt.Sprintf(`,"revoked_workers":[%q]}`, first["workerId"])
	call("PUT", "admin/pools/native", config.AdminToken, revoked, 204)
	register(first["workerId"], first["token"], 401)
	register(second["workerId"], second["token"], 200)
}

func TestIrohPoolTicketPublication(t *testing.T) {
	config := Config{
		ClientToken: "client-execution-test-token",
		ViewerToken: "viewer-execution-test-token",
		AdminToken:  "admin-execution-test-token",
	}
	path := filepath.Join(t.TempDir(), "execution.sqlite")
	open := func() *Scheduler {
		t.Helper()
		s, err := Open(path, config, nil)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	defer func() { s.Close() }()
	public, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	other, otherKey, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway := fmt.Sprintf("%x", public)
	call := func(method, path, token, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, HTTPPrefix+path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Authorization", "Bearer "+token)
		resp := httptest.NewRecorder()
		s.Handler().ServeHTTP(resp, req)
		if resp.Code != want {
			t.Fatalf("%s %s returned %d, want %d: %s", method, path, resp.Code, want, resp.Body)
		}
		return resp
	}
	const admin = "admin/pools/linux/iroh-pool-ticket"
	const publisher = "worker/iroh-pool-ticket/linux"
	pool := func(gateway string) string {
		return fmt.Sprintf(`{"id":"linux","name":"Linux","instance":"builds","iroh_gateway_id":%q}`, gateway)
	}
	makeTicket := func(endpoint, token string) string {
		payload := fmt.Sprintf(`{"endpoint":%q,"pool":"linux","relay":"https://relay.example","token":%q}`, endpoint, token)
		return irohPoolTicketPrefix + base64.RawURLEncoding.EncodeToString([]byte(payload))
	}
	authorization := func(key ed25519.PrivateKey, ticket string, issued time.Time) string {
		stamp := strconv.FormatInt(issued.UnixMilli(), 10)
		claim := irohTicketPublication + "linux:" + stamp + ":" + ticket
		sig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(claim)))
		return stamp + "." + sig
	}
	now := time.Now()
	previous := makeTicket(gateway, "fixture-enrollment-token-previous")
	current := makeTicket(gateway, "fixture-enrollment-token-current")
	call("PUT", publisher, authorization(key, current, now), current, http.StatusNotFound)
	call("PUT", "admin/instances", config.AdminToken, `{"name":"builds"}`, http.StatusNoContent)
	call("POST", "admin/pools", config.AdminToken, pool(gateway), http.StatusNoContent)
	call("GET", admin, config.AdminToken, "", http.StatusNotFound)
	call("GET", admin, config.ViewerToken, "", http.StatusUnauthorized)
	call("PUT", publisher, authorization(otherKey, current, now), current, http.StatusUnauthorized)
	call("PUT", publisher, authorization(key, previous, now), current, http.StatusUnauthorized)
	call("PUT", publisher, authorization(key, current, now.Add(-time.Hour)), current, http.StatusUnauthorized)
	wrongGateway := makeTicket(fmt.Sprintf("%x", other), "fixture-enrollment-token-other")
	call("PUT", publisher, authorization(otherKey, wrongGateway, now), wrongGateway, http.StatusForbidden)
	call("PUT", "worker/iroh-pool-ticket/other", authorization(key, current, now), current, http.StatusBadRequest)
	call("PUT", publisher, authorization(key, current, now), current, http.StatusNoContent)
	call("PUT", publisher, authorization(key, previous, now.Add(-time.Second)), previous, http.StatusNoContent)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	response := call("GET", admin, config.AdminToken, "", http.StatusOK)
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("Iroh pool ticket must be served with Cache-Control: no-store")
	}
	var result map[string]string
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || result["ticket"] != current {
		t.Fatal("expected the most recent gateway-signed ticket after restart")
	}
	call("PUT", "admin/pools/linux", config.AdminToken, pool(fmt.Sprintf("%x", other)), http.StatusNoContent)
	call("GET", admin, config.AdminToken, "", http.StatusNotFound)
	call("PUT", "admin/pools/linux", config.AdminToken, pool(gateway), http.StatusNoContent)
	call("GET", admin, config.AdminToken, "", http.StatusNotFound)
}
