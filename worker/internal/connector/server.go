package connector

import (
	"context"
	"crypto/subtle"
	"io"
	"net"
	"sync"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	pb "oasm-worker/internal/gen/connector"
)

// TokenLookup resolves the per-execution single-use connector auth token for
// an execution (one token = one execution, minted by the execution Manager
// before the container starts). Implemented by *execution.Manager via
// structural typing; the connector package never imports execution.
// When a lookup is wired, a registered execution must present EXACTLY its own
// token; executions without a registered token fall back to the shared secret.
type TokenLookup interface {
	RegisterToken(execID string) (string, bool)
}

// Server implements the ConnectorService gRPC server.
// Connector containers connect via bidi stream to register,
// receive execution commands, and stream results back.
type Server struct {
	pb.UnimplementedConnectorServiceServer

	proxy      *Proxy
	token      string // legacy shared secret for auth; empty = no auth (dev mode)
	lookup     TokenLookup
	notifier   IdleNotifier // pool handoff on Done / stream death (nil = legacy teardown)
	tlsEnabled bool         // mTLS activated via WORKER_CONNECTOR_TLS_* (all three set)
	lis        net.Listener
	grpcServer *grpc.Server
	logger     Logger
	mu         sync.Mutex
	running    bool
}

// tokenEqual compares credentials in constant time so response timing cannot
// leak a token prefix; an empty token never matches.
func tokenEqual(got, want string) bool {
	if got == "" || want == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// SetTokenLookup wires the per-execution single-use token resolver (called at
// startup, before serving). Nil clears it. Safe to call once.
func (s *Server) SetTokenLookup(l TokenLookup) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lookup = l
}

// SetPoolNotifier wires the warm-pool handoff: ReleaseToIdle is called after a
// clean Done (execution over, container+stream stay alive for reuse);
// ContainerDown is called when the stream dies unexpectedly (evict the
// container). Nil disables both notifications (legacy teardown behavior).
func (s *Server) SetPoolNotifier(n IdleNotifier) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.notifier = n
}

func (s *Server) notifyReleaseToIdle(execID string) {
	s.mu.Lock()
	n := s.notifier
	s.mu.Unlock()
	if n != nil {
		n.ReleaseToIdle(execID)
	}
}

func (s *Server) notifyContainerDown(execID string) {
	s.mu.Lock()
	n := s.notifier
	s.mu.Unlock()
	if n != nil {
		n.ContainerDown(execID)
	}
}

// SetLogger wires a protocol lifecycle logger. Nil disables logging (safe).
// The logger is also used for register/ack/done/stream-closed tracing.
func (s *Server) SetLogger(l Logger) {
	s.logger = l
}

func (s *Server) logInfo(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Info(msg, args...)
	}
}

func (s *Server) logWarning(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Warning(msg, args...)
	}
}

// MaxMessageBytes is the largest message a connector may send: a screenshot
// arrives as one Result of several MiB, over gRPC's 4 MiB default. The
// connector SDK uses the same limit.
const MaxMessageBytes = 16 << 20

// NewServer creates a ConnectorService server.
// addr: listen address (e.g. ":26276" or "0.0.0.0:26276").
// proxy: result forwarding proxy (must not be nil).
// token: shared secret for connector authentication (empty = no auth).
//
// Transport: mutual TLS is activated when all three WORKER_CONNECTOR_TLS_*
// env vars are set (see buildServerCreds); otherwise the server serves
// plaintext gRPC (backward compatible). Invalid TLS material with all three
// vars set is an error — an explicit mTLS request never silently degrades.
func NewServer(addr string, proxy *Proxy, token string) (*Server, error) {
	if proxy == nil {
		return nil, status.Error(codes.InvalidArgument, "proxy must not be nil")
	}
	lis, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to listen on %s: %v", addr, err)
	}
	creds, err := buildServerCreds()
	if err != nil {
		return nil, status.Errorf(codes.Internal, "connector server TLS: %v", err)
	}
	s := &Server{
		proxy:      proxy,
		token:      token,
		tlsEnabled: creds != nil,
		lis:        lis,
	}
	opts := []grpc.ServerOption{grpc.MaxRecvMsgSize(MaxMessageBytes)}
	if creds != nil {
		opts = append(opts, grpc.Creds(creds))
	}
	s.grpcServer = grpc.NewServer(opts...)
	pb.RegisterConnectorServiceServer(s.grpcServer, s)
	return s, nil
}

// TLSEnabled reports whether the server serves mutual TLS (all three
// WORKER_CONNECTOR_TLS_* env vars were set and material loaded). Used for
// startup logging only; certificate contents are never logged.
func (s *Server) TLSEnabled() bool {
	return s.tlsEnabled
}

// Addr returns the listener address (useful when using ":0" for random port).
func (s *Server) Addr() net.Addr {
	return s.lis.Addr()
}

// Port returns the TCP port the listener actually bound: the OS-assigned one
// when the server was created on port 0 (WORKER_CONNECTOR_PORT=0), which is
// what lets several workers share one host. 0 if the listener is not TCP.
func (s *Server) Port() int {
	if a, ok := s.lis.Addr().(*net.TCPAddr); ok {
		return a.Port
	}
	return 0
}

// Serve starts the gRPC server and blocks until ctx is cancelled (graceful
// stop → returns nil). If the underlying grpc server fails to serve — e.g.
// ErrServerStopped when Serve is re-entered after a stop — the error is
// returned promptly so the caller can log the real cause instead of seeing a
// swallowed nil. Caution: grpc's accept loop retries listener failures
// internally, so a broken listener only surfaces as nil on shutdown.
func (s *Server) Serve(ctx context.Context) error {
	s.mu.Lock()
	s.running = true
	s.mu.Unlock()

	done := make(chan struct{})
	errCh := make(chan error, 1)
	go func() {
		defer close(done)
		// Serve returns nil after GracefulStop; non-nil is a real failure the
		// caller must log (client.go's "connector server stopped: %v").
		if err := s.grpcServer.Serve(s.lis); err != nil {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		s.grpcServer.GracefulStop()
		<-done
		return nil
	case err := <-errCh:
		<-done
		return err
	}
}

// Connect implements the bidirectional streaming ConnectorService.
// Protocol:
//  1. Connector sends Register{token, execution_id} as first message.
//  2. Server rejects empty execution_id, validates token (per-execution
//     single-use token first; shared secret is the legacy fallback for
//     executions without a registered token), sends RegisterAck.
//  3. Connector streams Result/Done messages.
//  4. On Done or stream end, server cleans up.
func (s *Server) Connect(stream pb.ConnectorService_ConnectServer) error {
	// Step 1: First message must be Register
	msg, err := stream.Recv()
	if err != nil {
		return err
	}

	reg := msg.GetRegister()
	if reg == nil {
		return status.Error(codes.InvalidArgument, "first message must be Register")
	}

	execLabel := reg.ExecutionId
	s.logInfo("connector register: exec=%s job=%s tool=%s", execLabel, reg.JobId, reg.Tool)

	// Reject registers without execution_id: the execID is worker-assigned,
	// and an unmapped stream cannot be routed (ExecuteJob/Result go nowhere)
	// — accepting legacy empty IDs silently misroutes connectors. Nothing
	// legitimate omits it.
	if reg.ExecutionId == "" {
		execLabel = "(empty)"
		s.logWarning("connector registered: exec=%s ack=false reason=execution_id required", execLabel)
		return stream.Send(&pb.WorkerMessage{
			Message: &pb.WorkerMessage_RegisterAck{
				RegisterAck: &pb.RegisterAck{
					Accepted: false,
					Reason:   "execution_id required",
				},
			},
		})
	}

	// Validate token. With a TokenLookup wired, a registered execution must
	// present EXACTLY its own per-execution single-use token — a token minted
	// for another execution fails here (tokens never interchange). Executions
	// without a registered token fall back to the legacy shared secret.
	s.mu.Lock()
	lookup := s.lookup
	s.mu.Unlock()
	tokenOK := false
	if lookup != nil {
		// The worker mints a token for every execution it starts, so an
		// execution without one is accepted only with the shared secret.
		if tok, ok := lookup.RegisterToken(reg.ExecutionId); ok {
			tokenOK = tokenEqual(reg.Token, tok)
		} else if s.token != "" {
			tokenOK = tokenEqual(reg.Token, s.token)
		}
	} else if s.token != "" {
		tokenOK = tokenEqual(reg.Token, s.token)
	} else {
		tokenOK = true
	}
	if !tokenOK {
		s.logWarning("connector registered: exec=%s ack=false reason=invalid token", execLabel)
		return stream.Send(&pb.WorkerMessage{
			Message: &pb.WorkerMessage_RegisterAck{
				RegisterAck: &pb.RegisterAck{
					Accepted: false,
					Reason:   "invalid token",
				},
			},
		})
	}

	// Send RegisterAck{accepted: true}
	if err := stream.Send(&pb.WorkerMessage{
		Message: &pb.WorkerMessage_RegisterAck{
			RegisterAck: &pb.RegisterAck{Accepted: true},
		},
	}); err != nil {
		return err
	}
	s.logInfo("connector registered: exec=%s ack=true reason=", execLabel)

	// Map the stream to the execution advertised in Register so ExecuteJob
	// messages can be routed to this connector. A non-empty execution_id is
	// guaranteed here (rejected above), so the stream is always mapped.
	if err := s.proxy.RegisterConnector(reg.ExecutionId, stream); err != nil {
		return err
	}

	// Step 2: Read loop — receive results and done messages.
	//
	// Phase 2 warm pool: a Done ends the EXECUTION, not the stream. The
	// connector stays connected and waits for the next ExecuteJob, so the
	// container survives for reuse. The pool is notified (ReleaseToIdle) and
	// the loop CONTINUES. The stream only tears down on unexpected death
	// (EOF/error → ContainerDown → sweep), which keeps this handler from
	// returning until the container is removed.
	//
	// streamDown tears the container down for the execution that owns it NOW:
	// after warm-pool reuse that is a later execution than reg.ExecutionId,
	// whose pool and proxy mappings are already gone. Its result channel is
	// closed even if it never sent a Result, so its drain cannot hang.
	streamDown := func(err error) {
		owner := s.proxy.UnregisterConnector(stream)
		if owner == "" {
			owner = reg.ExecutionId
		}
		s.proxy.OnConnectorDown(owner)
		s.notifyContainerDown(owner)
		s.logWarning("connector stream closed: exec=%s err=%v", owner, err)
	}
	for {
		msg, err := stream.Recv()
		if err == io.EOF {
			// Stream ended without a Done (or the container was swept): the
			// container can never be reused — evict it from the pool.
			streamDown(err)
			return nil
		}
		if err != nil {
			// Stream error — evict the container.
			streamDown(err)
			return err
		}

		// The token only vouched for the stream's owner, and execution IDs are
		// guessable: a message naming any other execution (possibly another
		// tenant's on a shared worker) must not reach it.
		var claimed string
		switch m := msg.Message.(type) {
		case *pb.ConnectorMessage_Result:
			claimed = m.Result.ExecutionId
		case *pb.ConnectorMessage_Done:
			claimed = m.Done.ExecutionId
		default:
			continue
		}
		if owner := s.proxy.StreamOwner(stream); claimed == "" || claimed != owner {
			s.logWarning("connector message dropped: exec=%s stream owner=%s", claimed, owner)
			continue
		}

		switch m := msg.Message.(type) {
		case *pb.ConnectorMessage_Result:
			s.proxy.ForwardResult(m.Result.ExecutionId, m.Result.Data, m.Result.Findings)
		case *pb.ConnectorMessage_Done:
			// Not the error itself: it can hold a secret of the job, which only
			// the job's own log lines mask.
			s.logInfo("connector done: exec=%s failed=%t", m.Done.ExecutionId, m.Done.Error != "")
			if m.Done.Error != "" {
				s.proxy.SetConnectorError(m.Done.ExecutionId, m.Done.Error)
			}
			s.proxy.MarkDone(m.Done.ExecutionId)
			s.proxy.OnConnectorDown(m.Done.ExecutionId)
			// Keep the stream OPEN: the container goes back to the pool idle
			// and must be ready for the next ExecuteJob. The connector SDK
			// loops on Recv after its Done.
			// After an error the job's drain hands it back instead, once it has
			// read the last log lines for the error report.
			if m.Done.Error == "" {
				s.notifyReleaseToIdle(m.Done.ExecutionId)
			}
		}
	}
}
