package grpcclient

import (
	"bytes"
	"context"
	"os"
	"testing"

	workers "oasm-worker/internal/gen/workers"
)

// The worker sends the public half of a key it keeps next to its token, so
// core-api can seal job secrets to it; a restart sends the same key.
func TestJoinSendsThePersistedEncryptionPublicKey(t *testing.T) {
	srv := newTestServerWithLogger(t, &recordingLogger{})
	var sent []byte
	srv.workersSrv.joinFn = func(_ context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		sent = req.GetEncryptionPublicKey()
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("Join: %v", err)
	}

	if len(sent) != 65 {
		t.Fatalf("expected a 65-byte P-256 public key on Join, got %d bytes", len(sent))
	}
	if !bytes.Equal(sent, srv.client.encKey.PublicKey()) {
		t.Fatal("Join sent a key the client does not hold")
	}
	if info, err := os.Stat(srv.client.tokenFile + ".key"); err != nil {
		t.Fatalf("encryption key not stored next to the token: %v", err)
	} else if info.Size() == 0 {
		t.Fatal("encryption key file is empty")
	}
}

// This build sends subdomains/http_probe items as structured connector data;
// core gives those jobs only to workers that say so on Join.
func TestJoinAdvertisesStructuredConnectorData(t *testing.T) {
	srv := newTestServerWithLogger(t, &recordingLogger{})
	var sent *bool
	srv.workersSrv.joinFn = func(_ context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		sent = req.StructuredConnectorData
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("Join: %v", err)
	}
	if sent == nil || !*sent {
		t.Fatalf("JoinRequest.StructuredConnectorData = %v, want true", sent)
	}
}

// This build takes a single-data connector result (a screenshot) from the
// last finding's Data; core gives screenshot connector jobs only to workers
// that say so on Join.
func TestJoinAdvertisesSingleDataFromFindings(t *testing.T) {
	srv := newTestServerWithLogger(t, &recordingLogger{})
	var sent *bool
	srv.workersSrv.joinFn = func(_ context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		sent = req.SingleDataFromFindings
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("Join: %v", err)
	}
	if sent == nil || !*sent {
		t.Fatalf("JoinRequest.SingleDataFromFindings = %v, want true", sent)
	}
}

// This build runs agent browser calls in an Obscura session container; core
// sends BROWSER_CALL events only to workers that say so on Join.
func TestJoinAdvertisesObscuraBrowser(t *testing.T) {
	srv := newTestServerWithLogger(t, &recordingLogger{})
	var sent *bool
	srv.workersSrv.joinFn = func(_ context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
		sent = req.ObscuraBrowser
		return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
	}

	if err := srv.client.Join(context.Background()); err != nil {
		t.Fatalf("Join: %v", err)
	}
	if sent == nil || !*sent {
		t.Fatalf("JoinRequest.ObscuraBrowser = %v, want true", sent)
	}
}

// Core overwrites the worker's upstream capability on every Join, so the
// flag is always sent, false included.
func TestJoinSendsUpstreamCapability(t *testing.T) {
	for _, capable := range []bool{true, false} {
		srv := newTestServerWithLogger(t, &recordingLogger{})
		var sent *bool
		srv.workersSrv.joinFn = func(_ context.Context, req *workers.JoinRequest) (*workers.JoinResponse, error) {
			sent = req.UpstreamProxy
			return &workers.JoinResponse{WorkerId: "w-1", WorkerToken: "tok-1"}, nil
		}
		srv.client.SetUpstreamProxy(capable)

		if err := srv.client.Join(context.Background()); err != nil {
			t.Fatalf("Join: %v", err)
		}
		if sent == nil || *sent != capable {
			t.Fatalf("JoinRequest.UpstreamProxy = %v, want %v", sent, capable)
		}
	}
}
