package bazelfrontend

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	pb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/frontend/v1"
)

func (s *Service) queryResultPath(operationID string) string {
	return filepath.Join(s.path+".queries", operationID+".pb")
}

func (s *Service) recordQueryResult(op, result *pb.Operation) {
	if err := result.QueryResultError; err != "" {
		op.QueryResultError = strings.ToValidUTF8(err[:min(512, len(err))], "")
		return
	}
	if !result.QueryResultAvailable {
		return
	}
	if len(result.QueryResult) > legacyQueryResultLimit {
		op.QueryResultError = "The query protobuf exceeded the result size limit."
		return
	}
	if err := s.writeQueryResult(op.Id, result.QueryResult); err != nil {
		op.QueryResultError = "Could not save the query result."
		return
	}
	op.QueryResultAvailable = true
}

func (s *Service) writeQueryResult(id string, data []byte) error {
	path := s.queryResultPath(id)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".query-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, writeErr := f.Write(data)
	if err := errors.Join(writeErr, f.Sync(), f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (s *Service) serveStructuredOutput(format pb.OutputFormat, contentType string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		f := s.openStructuredOutput(r.PathValue("id"), r.PathValue("operation"), format)
		if f == nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", contentType)
		_, _ = io.Copy(w, f)
	}
}

func (s *Service) openStructuredOutput(id, operation string, format pb.OutputFormat) *os.File {
	s.mu.Lock()
	defer s.mu.Unlock()
	frontend := s.frontends[id]
	for _, op := range frontend.GetOperations() {
		available := format == queryProto && op.QueryResultAvailable ||
			format == moduleGraphJSON && op.ModuleGraphAvailable
		if op.Id == operation && available {
			file, _ := os.Open(s.runOutputPath(op.Id, format, false))
			return file
		}
	}
	return nil
}
