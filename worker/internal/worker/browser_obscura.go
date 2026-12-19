package worker

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/go-rod/rod"

	"oasm-worker/internal/config"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

const (
	// obscuraCDPPort is the port "obscura serve" binds in a session container.
	obscuraCDPPort = 9222
	// obscuraReadyTimeout bounds the wait for a started container's CDP
	// endpoint (~0.5 s measured).
	obscuraReadyTimeout = 10 * time.Second
	obscuraReadyPoll    = 100 * time.Millisecond
	// A session's agent-lane resources: one page uses ~56 MB RSS (measured).
	obscuraSessionCPU    = "1"
	obscuraSessionMemory = "512Mi"
	// Labels of a session container, besides the runtime's own.
	browserSessionLabel = "oasm.browser-session"
	browserWorkerLabel  = "oasm.worker"
	// obscuraProxyEnv is the only variable "obscura serve" gets its proxy
	// from. The standard ones are left out: Obscura honours NO_PROXY too,
	// and the connector default bypasses the worker's own address.
	obscuraProxyEnv = "OBSCURA_PROXY"
)

// obscuraServe is the session container's command. --allow-private-network
// turns off Obscura's own address check: the egress proxy is the guard (its
// policy, WORKER_EGRESS_ALLOW, and public-only on a shared worker). The image
// ships fonts for CJK and other scripts in /fonts, which Obscura's built-in
// set lacks (they would render as boxes).
var obscuraServe = []string{"/obscura", "serve", "--port", strconv.Itoa(obscuraCDPPort), "--host", "0.0.0.0", "--allow-private-network", "--font-dir", "/fonts"}

// browserSessionTag names a session in container labels, JobID and logs. The
// session id is the session's only credential, so only a short hash of it
// leaves this process.
func browserSessionTag(sessionID string) string {
	sum := sha256.Sum256([]byte(sessionID))
	return "browser-" + hex.EncodeToString(sum[:6])
}

// sessionExecutor is the part of execution.Manager an Obscura session uses.
type sessionExecutor interface {
	Submit(ctx context.Context, spec execution.JobSpec) (string, error)
	Inspect(ctx context.Context, id string) (runtime.InspectResult, error)
	Cancel(ctx context.Context, id string) error
}

// obscuraBackend runs each agent browser session in its own "obscura serve"
// container, registered as an agent-lane execution: it gets its own egress
// token and route, and it is never pooled. Leftover containers of a killed
// worker carry its oasm.worker_id, so the startup orphan reconcile removes
// them.
type obscuraBackend struct {
	exec sessionExecutor
	// ownerID is grpcclient.OwnerID, read per session: Join may mint the
	// worker's identity after startup.
	ownerID func() string
	cdpPort int // obscuraCDPPort; tests point it at a fake server
}

func newObscuraBackend(exec sessionExecutor, ownerID func() string) *obscuraBackend {
	return &obscuraBackend{exec: exec, ownerID: ownerID, cdpPort: obscuraCDPPort}
}

func (o *obscuraBackend) name() string { return config.BrowserBackendObscura }

func (o *obscuraBackend) open(ctx context.Context, req browserOpenRequest) (*rod.Browser, func(context.Context) error, error) {
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		return nil, nil, err
	}
	cdpToken := hex.EncodeToString(token)
	owner := o.ownerID()
	tag := browserSessionTag(req.SessionID)
	execID, err := o.exec.Submit(ctx, execution.JobSpec{
		Tool:      "browser",
		Image:     req.Image,
		JobID:     tag,
		WorkerID:  owner,
		Lane:      execution.AgentLane,
		Exclusive: true,
		// Pages are untrusted: nothing to reach or log in to the gateway.
		NoConnector: true,
		PublicOnly:  req.PublicOnly,
		Limits:      map[string]any{execution.JobCPUKey: obscuraSessionCPU, execution.JobMemoryKey: obscuraSessionMemory},
		Entrypoint:  obscuraServe,
		Env:         []string{"OBSCURA_CDP_TOKEN=" + cdpToken},
		ProxyEnv:    obscuraProxyEnv,
		Labels:      map[string]string{browserSessionLabel: tag, browserWorkerLabel: owner},
	})
	if err != nil {
		return nil, nil, fmt.Errorf("%w: start obscura: %w", errBrowserUnavailable, err)
	}
	remove := func(ctx context.Context) error { return o.exec.Cancel(ctx, execID) }
	fail := func(err error) error {
		cctx, cancel := newDetachedCleanupContext()
		defer cancel()
		_ = remove(cctx)
		return fmt.Errorf("%w: %w", errBrowserUnavailable, err)
	}
	addr, err := o.waitReady(ctx, execID, cdpToken)
	if err != nil {
		return nil, nil, fail(err)
	}
	// The websocket lives as long as the session; cancelling sessCtx closes
	// it. Browser.close is never sent: removing the container ends it.
	sessCtx, closeWS := context.WithCancel(context.Background())
	b, gone, err := dialObscura(sessCtx, "ws://"+addr+"/devtools/browser", cdpToken, nil)
	if err != nil {
		closeWS()
		return nil, nil, fail(err)
	}
	if req.OnGone != nil {
		// The container died (crash, OOM, kill): free the session now
		// instead of at the idle TTL. A close of our own is not news.
		go func() {
			select {
			case <-gone:
				if sessCtx.Err() == nil {
					req.OnGone()
				}
			case <-sessCtx.Done():
			}
		}()
	}
	return b, func(ctx context.Context) error {
		closeWS()
		return remove(ctx)
	}, nil
}

// waitReady waits for the container's CDP endpoint and returns its host:port.
func (o *obscuraBackend) waitReady(ctx context.Context, execID, token string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, obscuraReadyTimeout)
	defer cancel()
	// The endpoint is on the connector network; a proxy in the worker's own
	// environment must not reroute it.
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: time.Second}
	defer client.CloseIdleConnections()
	last := errors.New("no answer")
	for {
		res, err := o.exec.Inspect(ctx, execID)
		switch {
		case err != nil:
			last = err
		case !res.Running && res.Status != "" && res.Status != "created":
			return "", fmt.Errorf("obscura container %s (exit code %d)", res.Status, res.ExitCode)
		case res.Addr == "":
			last = errors.New("obscura container has no address on the connector network")
		default:
			addr := net.JoinHostPort(res.Addr, strconv.Itoa(o.cdpPort))
			if last = probeCDP(ctx, client, addr, token); last == nil {
				return addr, nil
			}
		}
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("obscura not ready after %s: %w", obscuraReadyTimeout, last)
		case <-time.After(obscuraReadyPoll):
		}
	}
}

func probeCDP(ctx context.Context, client *http.Client, addr, token string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/json/version", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("cdp endpoint answered %s", resp.Status)
	}
	return nil
}
