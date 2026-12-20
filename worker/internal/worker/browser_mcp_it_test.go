package worker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"oasm-worker/internal/egress"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/runtime"
)

const browserMCPITImage = "ghcr.io/oasm-platform/connector-obscura:0.2.9"

// TestBrowserMCP_Integration runs agent browser sessions on the real
// connector-obscura image (session mode) behind this worker's own egress
// proxy (in process), on a throwaway internal connector network: a public
// page, snapshot refs, a click by ref, private targets refused, the live
// view, browser_close, and a killed worker's leftover session (checked
// against the reconcile's owner match; the engine-wide reconcile itself only
// with OBSCURA_IT_RECONCILE=1). Every container it creates or removes carries
// this test's owner label or oasm.it=t5. Needs Docker, internet access and
// the image locally; run with OBSCURA_IT=1.
func TestBrowserMCP_Integration(t *testing.T) {
	if os.Getenv("OBSCURA_IT") != "1" {
		t.Skip("set OBSCURA_IT=1 to run against " + browserMCPITImage)
	}
	ctx := context.Background()
	suffix := itRandomHex(t, 4)
	network := "oasm-t5-it-" + suffix
	itDocker(t, "network", "create", "--internal", "--label", "oasm.it=t5", network)
	t.Cleanup(func() { _, _ = exec.Command("docker", "network", "rm", network).CombinedOutput() })
	gw := itDocker(t, "network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", network)

	// The worker's own address on the connector network: a page must never
	// reach it.
	var workerHits atomic.Int32
	ln, err := net.Listen("tcp", net.JoinHostPort(gw, "0"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			workerHits.Add(1)
			_ = c.Close()
		}
	}()
	// A private (RFC1918) target on the same network, outside any allowlist.
	private := "oasm-t5-private-" + suffix
	itDocker(t, "run", "-d", "--name", private, "--network", network, "--label", "oasm.it=t5", "nginx:alpine")
	t.Cleanup(func() { _, _ = exec.Command("docker", "rm", "-f", private).CombinedOutput() })
	privateIP := itDocker(t, "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", private)

	log := NewTuiLogger(nil, "t5-it")
	rt, err := runtime.NewDockerRuntime("", net.JoinHostPort(gw, "26276"), 26276, "", network)
	if err != nil {
		t.Fatal(err)
	}
	if internal, err := rt.ConnectorNetworkInternal(ctx); err != nil || !internal {
		t.Fatalf("network internal = %t, %v", internal, err)
	}
	mgr := execution.NewManager(rt, 0)
	srv, err := egress.NewServer(":0", mgr.ProxyAuth, egress.Options{
		DenyHosts: []string{gw, "localhost"}, Logger: log, Routes: egressRoutes(mgr.RouteFor),
	})
	if err != nil {
		t.Fatal(err)
	}
	srvCtx, stopSrv := context.WithCancel(ctx)
	t.Cleanup(stopSrv)
	go func() { _ = srv.Serve(srvCtx) }()
	rt.ConfigureEgress(runtime.WithEgressPort(rt.ConnectorAddr(), srv.Port()), "localhost", true)
	if ok, why := agentBrowserCapable(true, rt.CanRouteUpstream()); !ok {
		t.Fatalf("test setup: %s", why)
	}

	owner := "t5it" + suffix
	t.Cleanup(func() {
		out, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=oasm.worker_id="+owner).Output()
		for _, id := range strings.Fields(string(out)) {
			_, _ = exec.Command("docker", "rm", "-f", id).CombinedOutput()
		}
	})
	b := newBrowserMCP(mgr, func() string { return owner }, false)
	b.imagePresent = rt.ImagePresent
	b.log = log
	t.Cleanup(b.Shutdown)

	key := "b-" + itRandomHex(t, 32)
	nextID := 0
	call := func(key, tool string, args map[string]any, liveView bool) (string, bool, []byte) {
		t.Helper()
		nextID++
		body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": nextID, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args}})
		start := time.Now()
		resp, png, err := b.Call(ctx, "ws-it", false, key, browserMCPITImage, body, liveView)
		if err != nil {
			t.Fatalf("%s: worker error: %v", tool, err)
		}
		var msg struct {
			Result struct {
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
				IsError bool `json:"isError"`
			} `json:"result"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(resp, &msg); err != nil {
			t.Fatalf("%s: response %q: %v", tool, resp, err)
		}
		var text []string
		for _, c := range msg.Result.Content {
			text = append(text, c.Text)
		}
		out := strings.Join(text, "\n")
		failed := msg.Result.IsError || msg.Error != nil
		if msg.Error != nil {
			out = msg.Error.Message
		}
		t.Logf("%-20s %6s failed=%-5t png=%-6d %q", tool, time.Since(start).Round(time.Millisecond), failed, len(png), itFirstLine(out))
		return out, failed, png
	}
	sessionContainers := func(key string) []string {
		return strings.Fields(itDocker(t, "ps", "-aq", "--filter", "label="+browserSessionLabel+"="+browserSessionTag(key)))
	}

	// Public page, with the live view.
	out, failed, png := call(key, "browser_navigate", map[string]any{"url": "https://example.com/"}, true)
	if failed {
		t.Fatalf("navigate example.com: %s", out)
	}
	if !bytes.HasPrefix(png, []byte("\x89PNG\r\n\x1a\n")) {
		t.Errorf("live view is not a PNG (%d bytes)", len(png))
	}
	cids := sessionContainers(key)
	if len(cids) != 1 {
		t.Fatalf("session has %d containers", len(cids))
	}
	env := itDocker(t, "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", cids[0])
	if !strings.Contains(env, "ALL_PROXY=socks5h://") || !strings.Contains(env, "OASM_OBSCURA_MODE=session") {
		t.Error("session container lacks ALL_PROXY or session mode")
	}
	for _, bad := range []string{"NO_PROXY", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "WORKER_GRPC_ADDR", "WORKER_TOKEN", "EXECUTION_ID"} {
		if strings.Contains(env, "\n"+bad+"=") || strings.HasPrefix(env, bad+"=") {
			t.Errorf("session container env sets %s", bad)
		}
	}
	if insp := itDocker(t, "inspect", cids[0]); strings.Contains(insp, strings.TrimPrefix(key, "b-")) {
		t.Fatal("session key exposed in docker inspect")
	}

	// Snapshot refs, then a click by ref.
	out, failed, _ = call(key, "browser_snapshot", map[string]any{}, false)
	if failed || !strings.Contains(out, "ref=") || !strings.Contains(out, "Example Domain") {
		t.Fatalf("snapshot: %s", out)
	}
	m := regexp.MustCompile(`ref=(\S+)[^\n]*role=link`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("no link ref in snapshot:\n%s", out)
	}
	if out, failed, _ = call(key, "browser_click", map[string]any{"ref": m[1]}, true); failed {
		t.Fatalf("click %s: %s", m[1], out)
	}

	// Private targets are refused by the egress proxy: the RFC1918 page and
	// the worker's own address.
	if out, failed, _ = call(key, "browser_navigate", map[string]any{"url": "http://" + privateIP + "/"}, false); !failed && strings.Contains(out, "nginx") {
		t.Errorf("private target loaded: %s", out)
	}
	call(key, "browser_navigate", map[string]any{"url": "http://" + ln.Addr().String() + "/"}, false)
	if n := workerHits.Load(); n != 0 {
		t.Errorf("a page reached the worker's own address %d time(s)", n)
	}
	if logs := itDocker(t, "logs", private); strings.Contains(logs, "GET /") {
		t.Errorf("the private target was reached:\n%s", logs)
	}

	// browser_close ends the session and removes the container.
	if out, failed, _ = call(key, "browser_close", map[string]any{}, true); failed {
		t.Fatalf("browser_close: %s", out)
	}
	if b.count() != 0 {
		t.Fatalf("live sessions = %d after browser_close", b.count())
	}
	deadline := time.Now().Add(20 * time.Second)
	for (len(sessionContainers(key)) != 0 || mgr.ActiveCount() != 0) && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	if n := len(sessionContainers(key)); n != 0 || mgr.ActiveCount() != 0 {
		t.Fatalf("after browser_close: containers=%d execs=%d", n, mgr.ActiveCount())
	}

	// Worker "killed" with a live session: the next start's reconcile must
	// find it. By default this only checks, scoped to this test's owner, that
	// the leftover carries exactly what tier 2 matches (running,
	// oasm-managed, oasm.worker_id = owner); the t.Cleanup removes it. The
	// real reconcile is engine-wide (tier 1 force-removes every stopped
	// oasm-managed container of any owner), so it runs only with
	// OBSCURA_IT_RECONCILE=1 on an engine with no other OASM stack.
	key2 := "b-" + itRandomHex(t, 32)
	call(key2, "browser_navigate", map[string]any{"url": "https://example.com/"}, false)
	left := strings.Fields(itDocker(t, "ps", "-q", "--filter", "label=oasm.worker_id="+owner,
		"--filter", "label=oasm-managed=true", "--filter", "status=running"))
	if len(left) != 1 || len(sessionContainers(key2)) != 1 || sessionContainers(key2)[0] != left[0] {
		t.Fatalf("leftover session: owner's running containers %v, session's %v", left, sessionContainers(key2))
	}
	if os.Getenv("OBSCURA_IT_RECONCILE") != "1" {
		t.Log("leftover session matches the reconcile's tier 2; set OBSCURA_IT_RECONCILE=1 to run the engine-wide reconcile")
		return
	}
	rt2, err := runtime.NewDockerRuntime("", net.JoinHostPort(gw, "26276"), 26276, "", network)
	if err != nil {
		t.Fatal(err)
	}
	rep := reconcileStartupOrphans(ctx, rt2, owner, 30*time.Second)
	if n := len(sessionContainers(key2)); n != 0 || rep.OwnRunningRemoved != 1 {
		t.Fatalf("startup reconcile: report %+v, %d container(s) left", rep, n)
	}
	t.Logf("startup reconcile: %+v", rep)
}

func itRandomHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func itDocker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v: %s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func itFirstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i] + " …"
	}
	return s
}
