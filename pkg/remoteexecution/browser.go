package remoteexecution

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"strings"
	"time"

	re "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const browserWorkerPrefix = "browser-v1"

const browserSchema = `
CREATE TABLE browser_pools (
	pool TEXT PRIMARY KEY REFERENCES pools(id),
	invite TEXT NOT NULL, signing_key BLOB NOT NULL
);
CREATE TABLE browser_input_grants (
	lease TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
	hash TEXT NOT NULL, size INTEGER NOT NULL, kind INTEGER NOT NULL,
	PRIMARY KEY(lease, hash, size, kind)
);
CREATE TRIGGER clear_browser_input_grants AFTER UPDATE OF state ON leases
WHEN NEW.state NOT IN (1, 2)
BEGIN
	DELETE FROM browser_input_grants WHERE lease = NEW.id;
END;
PRAGMA user_version = 4;`

func (s *Scheduler) createBrowserPool(ctx context.Context, id, name string) error {
	settings := PoolConfig{ID: id, Name: name, Instance: id, Browser: true, Platform: map[string]string{
		"OSFamily": "Linux", "Arch": "arm64", "workerRuntime": "browser",
	}}
	if err := settings.validate(); err != nil || strings.TrimSpace(name) == "" {
		return status.Error(codes.InvalidArgument, "invalid browser pool ID or name")
	}
	var random [64]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	invite := base64.RawURLEncoding.EncodeToString(random[:32])
	return s.transaction(ctx, func(tx *sql.Tx) error {
		if _, err := readPoolSettings(ctx, tx, id); status.Code(err) != codes.NotFound {
			if err != nil {
				return err
			}
			return status.Error(codes.AlreadyExists, "a pool with that ID already exists")
		}
		if _, err := readInstance(ctx, tx, id); status.Code(err) != codes.NotFound {
			if err != nil {
				return err
			}
			return status.Error(codes.AlreadyExists, "a browser pool needs its own instance, and that name is already in use")
		}
		if err := ensureInstance(ctx, tx, id); err != nil {
			return err
		}
		if err := savePoolSettings(ctx, tx, settings); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO browser_pools(pool, invite, signing_key) VALUES(?, ?, ?)", id, invite, random[32:]); err != nil {
			return err
		}
		return poolEvent(ctx, tx, id)
	})
}

func browserInvite(ctx context.Context, db queryer, pool string) (string, error) {
	var secret string
	err := db.QueryRowContext(ctx, "SELECT invite FROM browser_pools WHERE pool = ?", pool).Scan(&secret)
	if errors.Is(err, sql.ErrNoRows) {
		return "", status.Error(codes.NotFound, "browser pool not found")
	}
	return secret, err
}

func browserSignature(signingKey []byte, claim string) string {
	mac := hmac.New(sha256.New, signingKey)
	mac.Write([]byte(claim))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Scheduler) enrollBrowser(ctx context.Context, poolID string) (workerID, token string, err error) {
	denied := status.Error(codes.Unauthenticated, "invalid browser pool invite")
	var invite string
	var signingKey []byte
	err = s.db.QueryRowContext(ctx, "SELECT invite, signing_key FROM browser_pools WHERE pool = ?", poolID).Scan(&invite, &signingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", denied
	}
	if err != nil {
		return "", "", err
	}
	if !tokenMatches(invite, requestToken(ctx)) {
		return "", "", denied
	}
	workerID = "browser-" + identifier()
	claim := browserWorkerPrefix + ":" + poolID + ":" + workerID
	return workerID, claim + ":" + browserSignature(signingKey, claim), nil
}

func browserWorkerPool(ctx context.Context, db queryer, id, token string) (PoolConfig, error) {
	denied := status.Error(codes.Unauthenticated, "invalid browser worker credential")
	poolID, remaining, ok := strings.Cut(strings.TrimPrefix(token, browserWorkerPrefix+":"), ":")
	worker, signature, hasSignature := strings.Cut(remaining, ":")
	if !ok || !hasSignature || worker != id || !validID.MatchString(poolID) || !strings.HasPrefix(id, "browser-") {
		return PoolConfig{}, denied
	}
	var signingKey []byte
	err := db.QueryRowContext(ctx, "SELECT signing_key FROM browser_pools WHERE pool = ?", poolID).Scan(&signingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return PoolConfig{}, denied
	}
	if err != nil {
		return PoolConfig{}, err
	}
	if !tokenMatches(browserSignature(signingKey, browserWorkerPrefix+":"+poolID+":"+id), signature) {
		return PoolConfig{}, denied
	}
	return readPoolSettings(ctx, db, poolID)
}

const (
	browserFile = iota + 1
	browserDirectory
	browserExpandedDirectory
)

func (s *Scheduler) authorizeBrowserInput(ctx context.Context, leaseID string, op *operationRecord, digest *re.Digest) error {
	var grant int
	var inputs []*re.Digest
	var directories []*re.Digest
	if digest.Hash == op.summary.ActionDigest.GetHash() && digest.SizeBytes == op.summary.ActionDigest.GetSizeBytes() {
		var action re.Action
		if err := s.readCAS(ctx, op.instance, digest, &action); err != nil {
			return err
		}
		inputs = append(inputs, action.CommandDigest)
		directories = append(directories, action.InputRootDigest)
	} else {
		err := s.db.QueryRowContext(ctx, `SELECT coalesce(max(kind), 0) FROM browser_input_grants
			WHERE lease = ? AND hash = ? AND size = ?`, leaseID, digest.Hash, digest.SizeBytes).Scan(&grant)
		if err != nil {
			return err
		}
		switch grant {
		case browserFile, browserExpandedDirectory:
			return nil
		case browserDirectory:
			var dir re.Directory
			if err := s.readCAS(ctx, op.instance, digest, &dir); err != nil {
				return err
			}
			for _, file := range dir.Files {
				inputs = append(inputs, file.GetDigest())
			}
			for _, child := range dir.Directories {
				directories = append(directories, child.GetDigest())
			}
		default:
			return status.Error(codes.PermissionDenied, "digest is outside the browser action inputs")
		}
	}
	return s.transaction(ctx, func(tx *sql.Tx) error {
		var active bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM leases WHERE id=? AND state=? AND deadline>?)",
			leaseID, executing, time.Now().UnixNano()).Scan(&active); err != nil {
			return err
		}
		if !active {
			return status.Error(codes.FailedPrecondition, "lease is no longer current")
		}
		var count int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM browser_input_grants WHERE lease=?", leaseID).Scan(&count); err != nil {
			return err
		}
		if count+len(inputs)+len(directories) > 20_000 {
			return status.Error(codes.ResourceExhausted, "too many browser action inputs")
		}
		add := func(digests []*re.Digest, kind int) error {
			for _, item := range digests {
				if err := checkDigest(item); err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO browser_input_grants(lease,hash,size,kind) VALUES(?,?,?,?)",
					leaseID, item.Hash, item.SizeBytes, kind); err != nil {
					return err
				}
			}
			return nil
		}
		if err := add(inputs, browserFile); err != nil {
			return err
		}
		if err := add(directories, browserDirectory); err != nil {
			return err
		}
		if grant == browserDirectory {
			return add([]*re.Digest{digest}, browserExpandedDirectory)
		}
		return nil
	})
}
