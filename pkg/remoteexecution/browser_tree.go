package remoteexecution

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"net/http"
	"strconv"
	"time"

	re "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

const (
	maxBrowserTreeBytes   = 8 << 20
	browserTreeBatchBytes = 2 << 20
	browserTreeNodeLimit  = 10000
)

type browserBlobKey struct {
	hash string
	size int64
}

// readBrowserTreeHTTP returns the original CAS bytes for directories reachable
// from the leased action's input root. Nothing in the HTTP request can select a
// different CAS root.
func (s *Scheduler) readBrowserTreeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now()
	sessionID, leaseID := r.PathValue("session"), r.PathValue("lease")
	if _, err := s.currentSession(ctx, s.db, sessionID, now); err != nil {
		writeError(w, err)
		return
	}
	lease, err := leaseForSession(ctx, s.db, leaseID, sessionID)
	if err != nil {
		writeError(w, err)
		return
	}
	if lease.attempt.State != executing || lease.deadline <= now.UnixNano() {
		writeError(w, status.Error(codes.FailedPrecondition, "lease is no longer current"))
		return
	}
	op, err := readOperation(ctx, s.db, lease.attempt.OperationName)
	if err != nil {
		writeError(w, err)
		return
	}
	result, err := s.browserTree(ctx, leaseID, op)
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(result)))
	_, _ = w.Write(result)
}

func (s *Scheduler) browserTree(ctx context.Context, leaseID string, op *operationRecord) ([]byte, error) {
	var action re.Action
	if err := s.readCAS(ctx, op.instance, op.summary.ActionDigest, &action); err != nil {
		return nil, err
	}

	grants := make(map[browserBlobKey]int)
	var pending []*re.Digest
	add := func(digest *re.Digest, kind int) error {
		if err := checkDigest(digest); err != nil {
			return err
		}
		key := browserBlobKey{digest.Hash, digest.SizeBytes}
		if grants[key] < kind {
			grants[key] = kind
			if kind == browserExpandedDirectory {
				pending = append(pending, digest)
			}
		}
		return nil
	}
	if err := add(action.CommandDigest, browserFile); err != nil {
		return nil, err
	}
	if err := add(action.InputRootDigest, browserExpandedDirectory); err != nil {
		return nil, err
	}

	var body bytes.Buffer
	var nodes int
	for start := 0; start < len(pending); {
		end := start
		var batchBytes int64
		for end < len(pending) && end-start < 64 {
			size := pending[end].SizeBytes
			if size > browserTreeBatchBytes {
				return nil, status.Error(codes.ResourceExhausted, "browser input directory exceeds tree batch limit")
			}
			if batchBytes+size > browserTreeBatchBytes {
				break
			}
			batchBytes += size
			end++
		}
		batch := pending[start:end]
		result, err := s.Backend.BatchReadBlobs(ctx, &re.BatchReadBlobsRequest{
			InstanceName: op.instance, Digests: batch, DigestFunction: re.DigestFunction_SHA256,
		})
		if err != nil {
			return nil, err
		}
		if len(result.GetResponses()) != len(batch) {
			return nil, status.Error(codes.Internal, "unexpected CAS result")
		}
		wanted := make(map[browserBlobKey]struct{}, len(batch))
		for _, digest := range batch {
			wanted[browserBlobKey{digest.Hash, digest.SizeBytes}] = struct{}{}
		}
		for _, entry := range result.Responses {
			digest := entry.GetDigest()
			key := browserBlobKey{digest.GetHash(), digest.GetSizeBytes()}
			if _, ok := wanted[key]; !ok {
				return nil, status.Error(codes.Internal, "unexpected CAS digest")
			}
			delete(wanted, key)
			if code := codes.Code(entry.GetStatus().GetCode()); code == codes.NotFound {
				return nil, missingDigest(digest)
			} else if code != codes.OK {
				return nil, status.ErrorProto(entry.GetStatus())
			}
			raw := entry.GetData()
			hash := sha256.Sum256(raw)
			if int64(len(raw)) != key.size || hex.EncodeToString(hash[:]) != key.hash {
				return nil, status.Error(codes.DataLoss, "input directory did not match its digest")
			}
			if body.Len()+4+len(raw) > maxBrowserTreeBytes {
				return nil, status.Error(codes.ResourceExhausted, "browser input tree exceeds metadata limit")
			}
			var dir re.Directory
			if err := proto.Unmarshal(raw, &dir); err != nil {
				return nil, status.Error(codes.InvalidArgument, "invalid input directory in CAS")
			}
			nodes += len(dir.Files) + len(dir.Directories) + len(dir.Symlinks)
			if nodes > browserTreeNodeLimit {
				return nil, status.Error(codes.ResourceExhausted, "too many browser input tree nodes")
			}
			for _, file := range dir.Files {
				if err := add(file.GetDigest(), browserFile); err != nil {
					return nil, err
				}
			}
			for _, child := range dir.Directories {
				if err := add(child.GetDigest(), browserExpandedDirectory); err != nil {
					return nil, err
				}
			}
			body.Write(binary.BigEndian.AppendUint32(nil, uint32(len(raw))))
			body.Write(raw)
		}
		start = end
	}

	err := s.transaction(ctx, func(tx *sql.Tx) error {
		var active bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM leases WHERE id=? AND state=? AND deadline>?)",
			leaseID, executing, time.Now().UnixNano()).Scan(&active); err != nil {
			return err
		}
		if !active {
			return status.Error(codes.FailedPrecondition, "lease is no longer current")
		}
		stmt, err := tx.PrepareContext(ctx, "INSERT OR IGNORE INTO browser_input_grants(lease,hash,size,kind) VALUES(?,?,?,?)")
		if err != nil {
			return err
		}
		defer stmt.Close()
		for key, kind := range grants {
			if _, err := stmt.ExecContext(ctx, leaseID, key.hash, key.size, kind); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return body.Bytes(), nil
}
