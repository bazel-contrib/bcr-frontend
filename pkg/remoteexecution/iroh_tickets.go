package remoteexecution

import (
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const irohPoolTicketPrefix = "bcr-rex-worker-v1:"
const irohTicketPublication = "bcr-iroh-pool-ticket-v1:"

const irohPoolTicketSchema = `
CREATE TABLE IF NOT EXISTS iroh_pool_tickets (
	pool TEXT PRIMARY KEY REFERENCES pools(id),
	gateway_id TEXT NOT NULL,
	issued_at INTEGER NOT NULL,
	ticket TEXT NOT NULL
);`

func (s *Scheduler) putIrohPoolTicket(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("pool")
	ticketBytes, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if err != nil || !validID.MatchString(id) {
		writeError(w, status.Error(codes.InvalidArgument, "invalid Iroh pool ticket"))
		return
	}
	ticket := string(ticketBytes)
	encoded, ok := strings.CutPrefix(ticket, irohPoolTicketPrefix)
	var info struct {
		Endpoint string `json:"endpoint"`
		Pool     string `json:"pool"`
	}
	body, err := base64.RawURLEncoding.DecodeString(encoded)
	if !ok || err != nil || json.Unmarshal(body, &info) != nil || info.Pool != id || !validIrohID.MatchString(info.Endpoint) {
		writeError(w, status.Error(codes.InvalidArgument, "invalid Iroh pool ticket"))
		return
	}

	issuedText, signatureText, _ := strings.Cut(requestToken(ctx), ".")
	issued, err := strconv.ParseInt(issuedText, 10, 64)
	now := time.Now()
	signature, sigErr := base64.RawURLEncoding.DecodeString(signatureText)
	key, _ := hex.DecodeString(info.Endpoint)
	if err != nil || sigErr != nil || issued < now.Add(-5*time.Minute).UnixMilli() ||
		issued > now.Add(30*time.Second).UnixMilli() ||
		!ed25519.Verify(ed25519.PublicKey(key), []byte(irohTicketPublication+id+":"+issuedText+":"+ticket), signature) {
		writeError(w, status.Error(codes.Unauthenticated, "invalid Iroh gateway signature"))
		return
	}

	err = s.transaction(ctx, func(tx *sql.Tx) error {
		pool, err := readPoolSettings(ctx, tx, id)
		if err != nil {
			return err
		}
		if pool.Browser || pool.IrohGatewayID != info.Endpoint {
			return status.Error(codes.PermissionDenied, "Iroh gateway is not configured for this pool")
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO iroh_pool_tickets(pool,gateway_id,issued_at,ticket)
			VALUES(?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET
			gateway_id=excluded.gateway_id, issued_at=excluded.issued_at, ticket=excluded.ticket
			WHERE iroh_pool_tickets.gateway_id != excluded.gateway_id OR iroh_pool_tickets.issued_at < excluded.issued_at`,
			id, info.Endpoint, issued, ticket)
		return err
	})
	if err != nil {
		writeError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Scheduler) getIrohPoolTicket(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var ticket string
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		pool, err := readPoolSettings(ctx, tx, r.PathValue("pool"))
		if err != nil {
			return err
		}
		if pool.IrohGatewayID == "" || pool.Browser {
			return status.Error(codes.FailedPrecondition, "configure an Iroh gateway for this pool first")
		}
		err = tx.QueryRowContext(ctx, "SELECT ticket FROM iroh_pool_tickets WHERE pool = ? AND gateway_id = ?",
			pool.ID, pool.IrohGatewayID).Scan(&ticket)
		if errors.Is(err, sql.ErrNoRows) {
			return status.Error(codes.NotFound, "the Iroh gateway has not published a ticket for this pool")
		}
		return err
	})
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"ticket": ticket})
}
