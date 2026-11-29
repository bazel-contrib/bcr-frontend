package bazelfrontend

import (
	"context"
	"io"
	"net"
	"net/http"
	"slices"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const HTTPPrefix = "/api/bazel-frontend/"

func (s *Service) Handler(origins ...string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+HTTPPrefix+"frontends", jsonRoute(
		func(*http.Request) *pb.ListFrontendsRequest { return new(pb.ListFrontendsRequest) }, s.ListFrontends))
	mux.HandleFunc("GET "+HTTPPrefix+"frontends/{id}", jsonRoute(
		func(r *http.Request) *pb.GetFrontendRequest {
			return &pb.GetFrontendRequest{FrontendId: r.PathValue("id")}
		}, s.GetFrontend))
	mux.HandleFunc("GET "+HTTPPrefix+"frontends/{id}/commands/{operation}/query-result", s.serveStructuredOutput(queryProto, "application/octet-stream"))
	mux.HandleFunc("GET "+HTTPPrefix+"frontends/{id}/commands/{operation}/module-graph", s.serveStructuredOutput(moduleGraphJSON, "application/json"))
	mux.HandleFunc("POST "+HTTPPrefix+"frontends/{id}/commands", jsonRoute(
		func(r *http.Request) *pb.StartCommandRequest {
			return &pb.StartCommandRequest{FrontendId: r.PathValue("id")}
		}, s.StartCommand))
	mux.HandleFunc("POST "+HTTPPrefix+"frontends/{id}/commands/{operation}/cancel", jsonRoute(
		func(r *http.Request) *pb.CancelCommandRequest {
			return &pb.CancelCommandRequest{FrontendId: r.PathValue("id"), OperationId: r.PathValue("operation")}
		}, s.CancelCommand))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Add("Vary", "Origin")
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		if r.TLS == nil && !net.ParseIP(host).IsLoopback() {
			http.Error(w, "Bazel Frontend requires TLS", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if !slices.Contains(origins, origin) {
				http.Error(w, "origin is not allowed", http.StatusForbidden)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if !authorized(r.Header.Get("Authorization"), s.controlToken) {
			http.Error(w, "invalid Bazel Frontend credential", http.StatusUnauthorized)
			return
		}
		ctx := metadata.NewIncomingContext(r.Context(), metadata.Pairs("authorization", r.Header.Get("Authorization")))
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func jsonRoute[Req, Resp proto.Message](request func(*http.Request) Req, call func(context.Context, Req) (Resp, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		req := request(r)
		if start, ok := any(req).(*pb.StartCommandRequest); ok {
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256<<10))
			start.Command = new(pb.Command)
			if err != nil || protojson.Unmarshal(body, start.Command) != nil {
				http.Error(w, "invalid command JSON", http.StatusBadRequest)
				return
			}
		}
		result, err := call(r.Context(), req)
		if err != nil {
			code := http.StatusInternalServerError
			switch status.Code(err) {
			case codes.Unauthenticated:
				code = http.StatusUnauthorized
			case codes.InvalidArgument:
				code = http.StatusBadRequest
			case codes.NotFound:
				code = http.StatusNotFound
			case codes.FailedPrecondition:
				code = http.StatusConflict
			}
			http.Error(w, status.Convert(err).Message(), code)
			return
		}
		body, err := protojson.Marshal(result)
		if err != nil {
			http.Error(w, "could not encode frontend response", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}
}
