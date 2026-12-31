package grpcclient

import (
	"context"
	"net"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/keepalive"

	workers "oasm-worker/internal/gen/workers"
)

// A connection that dies without a word (a NAT that forgot it, a host that lost
// power) is replaced: the worker joins again over a new one.
func TestConnectLeavesADeadConnection(t *testing.T) {
	defer func(p keepalive.ClientParameters) { keepaliveParams = p }(keepaliveParams)
	keepaliveParams = keepalive.ClientParameters{Time: 10 * time.Second, Timeout: time.Second} // gRPC's minimum

	joined := make(chan struct{}, 8)
	fake := &fakeWorkersService{
		joinFn: func(context.Context, *workers.JoinRequest) (*workers.JoinResponse, error) {
			joined <- struct{}{}
			return &workers.JoinResponse{WorkerId: "w1", WorkerToken: "tok"}, nil
		},
		aliveFn: func(_ *workers.AliveRequest, s workers.WorkersService_AliveServer) error {
			_ = s.Send(&workers.AliveResponse{})
			<-s.Context().Done()
			return nil
		},
	}
	listen := func() net.Listener {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	backend, front := listen(), listen()
	srv := grpc.NewServer()
	workers.RegisterWorkersServiceServer(srv, fake)
	go func() { _ = srv.Serve(backend) }()
	defer srv.Stop()
	defer front.Close()

	// The first connection stops passing data once dead is set, and stays open.
	var dead atomic.Bool
	go func() {
		for first := true; ; first = false {
			client, err := front.Accept()
			if err != nil {
				return
			}
			server, err := net.Dial("tcp", backend.Addr().String())
			if err != nil {
				return
			}
			pass := func(dst, src net.Conn, first bool) {
				buf := make([]byte, 32<<10)
				for {
					n, err := src.Read(buf)
					if err != nil {
						_ = dst.Close()
						return
					}
					if !first || !dead.Load() {
						_, _ = dst.Write(buf[:n])
					}
				}
			}
			go pass(server, client, first)
			go pass(client, server, first)
		}
	}()

	t.Setenv("WORKER_TOKEN_FILE", filepath.Join(t.TempDir(), "tok"))
	c, err := NewClient("key", front.Addr().String(), &noOpLogger{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go c.Connect(ctx, make(chan bool, 1))
	<-joined
	time.Sleep(300 * time.Millisecond)
	dead.Store(true)
	select {
	case <-joined:
	case <-time.After(25 * time.Second):
		t.Fatal("the worker waits on the dead connection")
	}
}
