package remoteexecution

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const httpWorkerPrefix = "http-worker-v1"

var httpWorkerID = regexp.MustCompile(`^http-[a-f0-9]{32}$`)

const workerEnrollmentSchema = `
CREATE TABLE http_worker_enrollment (
	pool TEXT PRIMARY KEY REFERENCES pools(id),
	enrollment_key TEXT NOT NULL,
	signing_key BLOB NOT NULL
);
PRAGMA user_version = 6;`

func workerSignature(signingKey []byte, claim string) string {
	mac := hmac.New(sha256.New, signingKey)
	mac.Write([]byte(claim))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Scheduler) workerEnrollmentKey(ctx context.Context, poolID string, rotate bool) (string, error) {
	var key string
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		pool, err := readPoolSettings(ctx, tx, poolID)
		if err != nil {
			return err
		}
		if pool.Browser {
			return status.Error(codes.FailedPrecondition, "browser pools use browser invitations")
		}

		if !rotate {
			err := tx.QueryRowContext(ctx, "SELECT enrollment_key FROM http_worker_enrollment WHERE pool = ?", poolID).Scan(&key)
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}

		var secret [64]byte
		if _, err := rand.Read(secret[:]); err != nil {
			return err
		}
		key = base64.RawURLEncoding.EncodeToString(secret[:32])
		// The signing key survives rotation, so already enrolled workers keep their credentials.
		_, err = tx.ExecContext(ctx, `INSERT INTO http_worker_enrollment(pool, enrollment_key, signing_key)
			VALUES(?, ?, ?) ON CONFLICT(pool) DO UPDATE SET enrollment_key=excluded.enrollment_key`,
			poolID, key, secret[32:])
		return err
	})
	return key, err
}

func (s *Scheduler) serveWorkerEnrollmentKey(w http.ResponseWriter, r *http.Request) {
	key, err := s.workerEnrollmentKey(r.Context(), r.PathValue("pool"), r.Method == http.MethodPut)
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"key": key})
}

func (s *Scheduler) enrollHTTPWorker(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	poolID := r.PathValue("pool")
	var enrollmentKey string
	var signingKey []byte
	err := s.db.QueryRowContext(ctx, "SELECT enrollment_key, signing_key FROM http_worker_enrollment WHERE pool = ?", poolID).
		Scan(&enrollmentKey, &signingKey)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeError(w, err)
		return
	}
	if err != nil || !tokenMatches(enrollmentKey, requestToken(ctx)) {
		writeError(w, status.Error(codes.Unauthenticated, "invalid worker pool enrollment key"))
		return
	}
	workerID := "http-" + identifier()
	claim := httpWorkerPrefix + ":" + poolID + ":" + workerID
	token := claim + ":" + workerSignature(signingKey, claim)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"workerId": workerID, "token": token})
}

func httpWorkerPool(ctx context.Context, db queryer, id, token string) (PoolConfig, error) {
	denied := status.Error(codes.Unauthenticated, "invalid HTTP worker credential")
	poolID, remaining, ok := strings.Cut(strings.TrimPrefix(token, httpWorkerPrefix+":"), ":")
	worker, signature, hasSignature := strings.Cut(remaining, ":")
	if !ok || !hasSignature || worker != id || !validID.MatchString(poolID) || !httpWorkerID.MatchString(id) {
		return PoolConfig{}, denied
	}
	var signingKey []byte
	err := db.QueryRowContext(ctx, "SELECT signing_key FROM http_worker_enrollment WHERE pool = ?", poolID).Scan(&signingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return PoolConfig{}, denied
	}
	if err != nil {
		return PoolConfig{}, err
	}
	if !tokenMatches(workerSignature(signingKey, httpWorkerPrefix+":"+poolID+":"+id), signature) {
		return PoolConfig{}, denied
	}
	pool, err := readPoolSettings(ctx, db, poolID)
	if err != nil {
		return PoolConfig{}, err
	}
	if pool.Browser || slices.Contains(pool.RevokedWorkers, id) {
		return PoolConfig{}, denied
	}
	return pool, nil
}
