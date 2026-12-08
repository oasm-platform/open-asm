package worker

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"oasm-worker/internal/config"
	"oasm-worker/internal/egress"
	workers "oasm-worker/internal/gen/workers"
	"oasm-worker/internal/security"
)

// agentProxy routes agent host shell commands through the worker egress
// proxy so their HTTP requests are attributed to the agent session. A nil
// *agentProxy (no egress server: disabled, no Docker, CLI mode) keeps the
// commands on direct egress.
type agentProxy struct {
	runs     *egress.RunCredentials
	port     int
	grpcHost string
	recorder *egress.Recorder
	// ca is the interception CA; nil = interception unavailable. systemBundle
	// is the host's trusted roots, which the per-command bundle must keep.
	ca           interceptionCA
	systemBundle []byte
}

// interceptionCA is the part of security.InterceptionCA a command's trust env
// needs. CertPEM is read per command: the CA is replaced after a clock step.
type interceptionCA interface {
	CertPEM() []byte
}

type egressLogReporter interface {
	ReportEgressHttpLogs(ctx context.Context, events []egress.HTTPEvent, dropped uint64) (*workers.EgressHttpLogAck, error)
}

// newEgressRecorder ships the proxy's request logs to core-api. Rejected rows
// are only logged: core-api rejects them for good (unknown session, wrong
// worker), so a resend would be rejected again.
func newEgressRecorder(client egressLogReporter, log egress.Logger) *egress.Recorder {
	return egress.NewRecorder(egress.RecorderOptions{
		Logger: log,
		Send: func(ctx context.Context, batch []egress.HTTPEvent, dropped uint64) error {
			ack, err := client.ReportEgressHttpLogs(ctx, batch, dropped)
			if err != nil {
				return classifyReportErr(err)
			}
			if ack.GetRejected() > 0 {
				log.Warning("core-api rejected %d of %d agent http log rows", ack.GetRejected(), len(batch))
			}
			return nil
		},
	})
}

// classifyReportErr tells the recorder which failures a resend cannot fix.
func classifyReportErr(err error) error {
	switch status.Code(err) {
	case codes.Unimplemented:
		return egress.Unsupported(err)
	case codes.PermissionDenied, codes.Unauthenticated, codes.InvalidArgument:
		return egress.Permanent(err)
	}
	return err
}

// flushWait bounds how long EXIT waits for a command's request logs: logging
// must never hold up the agent for long when core-api is slow or down.
const flushWait = 2 * time.Second

// flush waits until the command's recorded requests reached core-api. It is
// detached from the command ctx: a cancelled stream must not skip the wait
// that keeps EXIT behind the command's log rows. Keyed by run, not session:
// a long scan elsewhere in the session must not hold this command's EXIT.
func (p *agentProxy) flush(runID string) {
	if p == nil || p.recorder == nil || runID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), flushWait)
	defer cancel()
	p.recorder.FlushRun(ctx, runID)
}

// proxyUser fills the userinfo user slot; the token goes in the password,
// which the egress proxy also accepts. Some clients (GNU wget 1.x) only send
// credentials when both halves are set.
const proxyUser = "oasm"

// env returns the proxy variables for one command's token. No ALL_PROXY:
// run tokens are HTTP-only, the SOCKS half does not accept them.
func (p *agentProxy) env(token string) []string {
	if p == nil {
		return nil
	}
	proxyURL := (&url.URL{Scheme: "http", User: url.UserPassword(proxyUser, token), Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(p.port))}).String()
	noProxy := []string{"localhost", "127.0.0.1", "::1"}
	if p.grpcHost != "" {
		noProxy = append(noProxy, p.grpcHost)
	}
	np := strings.Join(noProxy, ",")
	return []string{
		"HTTP_PROXY=" + proxyURL,
		"HTTPS_PROXY=" + proxyURL,
		"http_proxy=" + proxyURL,
		"https_proxy=" + proxyURL,
		"NO_PROXY=" + np,
		"no_proxy=" + np,
	}
}

// writeWgetRC writes a wget2 config with the proxy credentials: wget2
// ignores userinfo in http_proxy and would get 407 from the egress proxy.
// It goes in os.TempDir, not the session dir the command can list and keep.
// A non-empty caBundle adds the interception trust, which wget2 only takes
// from its config or --ca-certificate.
func writeWgetRC(token, caBundle string) (string, error) {
	f, err := os.CreateTemp("", "oasm-wget2rc-*")
	if err != nil {
		return "", err
	}
	_, err = fmt.Fprintf(f, "http-proxy-user = %s\nhttp-proxy-password = %s\n", proxyUser, token)
	if err == nil && caBundle != "" {
		_, err = fmt.Fprintf(f, "ca-certificate = %s\n", caBundle)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

// writeCABundle writes the system roots plus the interception CA to a 0600
// temp file. Clients replace, not extend, their trust store from these env
// vars, so the roots must be in the file for passthrough connections.
func (p *agentProxy) writeCABundle() (string, error) {
	f, err := os.CreateTemp("", "oasm-ca-bundle-*")
	if err != nil {
		return "", err
	}
	_, err = f.Write(append(append(append([]byte{}, p.systemBundle...), '\n'), p.ca.CertPEM()...))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

// commandEgress is what core-api asked for a command's proxied traffic.
type commandEgress struct {
	intercept bool
	headers   []egress.Header
}

func commandEgressOf(resp *workers.RemoteExecuteSubscribeResponse) commandEgress {
	eg := commandEgress{intercept: resp.GetInterceptTls()}
	for _, h := range resp.GetEgressHeaders() {
		if h != nil {
			eg.headers = append(eg.headers, egress.Header{Name: h.GetName(), Value: h.GetValue()})
		}
	}
	return eg
}

// commandEnv builds a host command's env and, with the proxy active, issues
// its run token; runID keys flush. intercept is honoured only when the CA is
// available and the bundle could be written. release revokes the token
// (closing the connections still open under it) and removes the temp files;
// it must be called once the command has exited and is safe to call again.
func (p *agentProxy) commandEnv(toolPath, sessionID string, eg commandEgress, log egress.Logger) (env []string, runID string, release func()) {
	if p == nil {
		return setupCmdEnv(toolPath, false), "", func() {}
	}
	var bundle string
	if eg.intercept && p.ca != nil {
		var err error
		if bundle, err = p.writeCABundle(); err != nil {
			// Not worth failing the command: it just runs unintercepted.
			log.Warning("agent proxy: cannot write CA bundle, running without TLS interception: %v", err)
			bundle = ""
		}
	}
	token, revoke := p.runs.Issue(sessionID, bundle != "", eg.headers...)
	run, _ := p.runs.Lookup(token)
	env = append(setupCmdEnv(toolPath, true), p.env(token)...)
	if bundle != "" {
		env = append(env,
			"SSL_CERT_FILE="+bundle,
			"CURL_CA_BUNDLE="+bundle,
			"REQUESTS_CA_BUNDLE="+bundle,
			"GIT_SSL_CAINFO="+bundle,
			"NODE_EXTRA_CA_CERTS="+bundle,
			"OASM_TLS_INTERCEPTED=1",
		)
	}
	rc, err := writeWgetRC(token, bundle)
	if err != nil {
		// wget2 alone loses the proxy; every other client still works.
		log.Warning("agent proxy: cannot write wget2 config, wget2 will get 407: %v", err)
	} else {
		env = append(env, "WGET2RC="+rc)
	}
	var once sync.Once
	return env, run.ID, func() {
		once.Do(func() {
			revoke()
			if rc != "" {
				_ = os.Remove(rc)
			}
			if bundle != "" {
				_ = os.Remove(bundle)
			}
		})
	}
}

// loadInterceptionCA returns the CA (nil = never intercept) and the system
// bundle its per-command trust files are built on. The CA is only created
// when interception can work: not vetoed by the operator and a system bundle
// exists, since without one the replacement trust store would break every
// passthrough connection.
func loadInterceptionCA(cfg *config.Config, log egress.Logger) (*security.InterceptionCA, []byte) {
	if !config.EgressTLSInterceptEnabled(*cfg) {
		log.Info("TLS interception disabled (WORKER_EGRESS_TLS_INTERCEPT=%q)", cfg.EgressTLSIntercept)
		return nil, nil
	}
	bundle := systemCABundle(os.Getenv, readCAFile)
	if bundle == nil {
		log.Warning("TLS interception disabled: no system CA bundle found")
		return nil, nil
	}
	if err := security.ProtectProcessMemory(); err != nil {
		log.Warning("TLS interception disabled: cannot protect the CA key in memory: %v", err)
		return nil, nil
	}
	ca, err := security.NewInterceptionCA(time.Now)
	if err != nil {
		log.Warning("TLS interception disabled: cannot create CA: %v", err)
		return nil, nil
	}
	return ca, bundle
}

// staleTempAge is far beyond any agent command we have seen; younger files
// may belong to another worker process on this host.
const staleTempAge = 24 * time.Hour

// removeStaleTempFiles deletes the per-command temp files (proxy credentials,
// CA bundles) that a killed worker could not remove on command exit.
func removeStaleTempFiles(dir string, now time.Time) {
	for _, pattern := range []string{"oasm-ca-bundle-*", "oasm-wget2rc-*"} {
		paths, _ := filepath.Glob(filepath.Join(dir, pattern))
		for _, path := range paths {
			info, err := os.Lstat(path)
			if err == nil && info.Mode().IsRegular() && now.Sub(info.ModTime()) > staleTempAge {
				_ = os.Remove(path)
			}
		}
	}
}
