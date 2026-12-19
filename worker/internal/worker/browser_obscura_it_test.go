package worker

import (
	"bytes"
	"context"
	"fmt"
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

const obscuraSessionITImage = "ghcr.io/oasm-platform/connector-obscura:0.2.9"

// TestObscuraSessions_Integration runs agent browser sessions on the real
// connector-obscura image behind this worker's own egress proxy (in process),
// on a throwaway internal network: open, snapshot, the Browser-tab JPEG,
// close, idle expiry, and the startup sweep after a "killed" worker. Needs
// Docker and the image locally; run with OBSCURA_IT=1.
func TestObscuraSessions_Integration(t *testing.T) {
	if os.Getenv("OBSCURA_IT") != "1" {
		t.Skip("set OBSCURA_IT=1 to run against " + obscuraSessionITImage)
	}
	ctx := context.Background()
	suffix := randomHex(t, 4)
	network := "oasm-r5-it-" + suffix
	docker(t, "network", "create", "--internal", "--label", "oasm.it=r5", network)
	t.Cleanup(func() { _, _ = exec.Command("docker", "network", "rm", network).CombinedOutput() })
	gw := docker(t, "network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", network)

	// The worker's own address on the connector network: a page must never
	// reach it, even though a connector's NO_PROXY would bypass it.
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

	// The page also loads an image from the worker's address. PAGE travels
	// in the env so the HTML needs no shell quoting.
	site := func(name, title string) string {
		page := fmt.Sprintf(`<html><head><title>%s</title></head><body><h1>%s</h1><a href="/">home</a>`+
			`<input id="q" placeholder="query"><select id="s"><option>a</option><option>b</option></select>`+
			`<input type="checkbox" id="c"><button onclick="document.title='clicked'">go</button>`+
			`<img src="http://%s/pixel.png"><iframe srcdoc="<p>inner</p>"></iframe></body></html>`, title, title, ln.Addr())
		return runContainer(t, name, network, "nginx:alpine", "-e", "PAGE="+page, "--", "sh", "-c",
			`printf '%s' "$PAGE" > /usr/share/nginx/html/index.html && exec nginx -g 'daemon off;'`)
	}
	allowed := containerIP(t, site("oasm-r5-site-"+suffix, "r5 allowed"))
	deniedName := site("oasm-r5-denied-"+suffix, "r5 denied")
	denied := containerIP(t, deniedName)

	log := NewTuiLogger(nil, "r5-it")
	rt, err := runtime.NewDockerRuntime("", net.JoinHostPort(gw, "26276"), 26276, "", network)
	if err != nil {
		t.Fatal(err)
	}
	if internal, err := rt.ConnectorNetworkInternal(ctx); err != nil || !internal {
		t.Fatalf("network internal = %t, %v", internal, err)
	}
	mgr := execution.NewManager(rt, 0)
	mgr.SetPool(execution.NewPoolManager(time.Minute, 4, 1))
	allow, err := egress.ParseAllow(allowed + "/32")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := egress.NewServer(":0", mgr.ProxyAuth, egress.Options{
		DenyHosts: []string{gw, "localhost"}, Allow: allow, Logger: log, Routes: egressRoutes(mgr.RouteFor),
	})
	if err != nil {
		t.Fatal(err)
	}
	srvCtx, stopSrv := context.WithCancel(ctx)
	t.Cleanup(stopSrv)
	go func() { _ = srv.Serve(srvCtx) }()
	rt.ConfigureEgress(runtime.WithEgressPort(rt.ConnectorAddr(), srv.Port()), "localhost", true)
	if !rt.CanRouteUpstream() {
		t.Fatal("test setup must confine containers to the egress proxy")
	}

	owner := "r5it" + suffix
	t.Cleanup(func() {
		out, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=oasm.worker="+owner).Output()
		for _, id := range strings.Fields(string(out)) {
			_, _ = exec.Command("docker", "rm", "-f", id).CombinedOutput()
		}
	})
	a := newAgentBrowsers(log, nil)
	a.obscura = newObscuraBackend(mgr, func() string { return owner })
	a.life = newSandboxSessions(3*time.Second, maxBrowserSessions, a.release)
	t.Cleanup(a.shutdown)

	run := func(line string) browserResult {
		t.Helper()
		start := time.Now()
		r, err := a.runWithScreenshot(ctx, line, obscuraSessionITImage)
		if err != nil {
			t.Fatalf("%s: worker error: %v", line, err)
		}
		t.Logf("%-40s %6s failed=%-5t shot=%-6d %q", line, time.Since(start).Round(time.Millisecond), r.failed, len(r.shot), firstLine(r.out))
		return r
	}
	sessionContainers := func(id string) []string {
		return strings.Fields(docker(t, "ps", "-aq", "--filter", "label=oasm.browser-session="+browserSessionTag(id)))
	}

	// open → snapshot → Browser-tab JPEG → close.
	r := run("open http://" + allowed + "/")
	m := regexp.MustCompile(`session: (b-[0-9a-f]{32})`).FindStringSubmatch(r.out)
	if r.failed || m == nil || !strings.Contains(r.out, "r5 allowed") {
		logs, _ := exec.Command("docker", "logs", "--tail", "30", strings.Join(sessionContainers(m[1]), "")).CombinedOutput()
		t.Fatalf("open: %s\nsession container log:\n%s", r.out, logs)
	}
	id := m[1]
	assertJPEG(t, "open", r.shot)
	cids := sessionContainers(id)
	if len(cids) != 1 {
		t.Fatalf("session %s has %d containers", id, len(cids))
	}
	env := docker(t, "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", cids[0])
	for _, bad := range []string{"NO_PROXY", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"} {
		if strings.Contains(env, bad+"=") {
			t.Errorf("session container env sets %s", bad)
		}
	}
	if !strings.Contains(env, "OBSCURA_PROXY=socks5h://") {
		t.Error("session container has no OBSCURA_PROXY")
	}
	if args := docker(t, "inspect", "-f", "{{json .Path}} {{json .Args}}", cids[0]); strings.Contains(args, "socks5h") || strings.Contains(args, "proxy") {
		t.Errorf("proxy in argv: %s", args)
	}

	r = run("-s " + id + " snapshot -i")
	if r.failed || !strings.Contains(r.out, "home") {
		t.Fatalf("snapshot: %s", r.out)
	}
	assertJPEG(t, "snapshot", r.shot)

	// The rest of the command set, recorded for the per-command work (R6).
	for _, c := range []string{
		"title", "url", "get text h1", "get count a", "get html h1", "get attr #q placeholder", "get box h1", "is visible h1",
		"snapshot", "click @e1", "fill #q hello", "get value #q", "type #q x", "press Enter", "hover h1", "focus #q",
		"select #s b", "get value #s", "check #c", "is checked #c", "uncheck #c", "click button", "title", "scroll down 200", "scrollintoview h1", "drag h1 #q", "mouse move 10 10",
		"find role link", "find role link click", "find text home", "find label query", "find testid x", "find placeholder query fill abc", "wait h1", "wait 100", "wait --text r5",
		"wait --load", "wait --fn true", "eval document.title", "eval 1+", "mouse down", "mouse up", "mouse wheel 0 100", "dblclick h1", "click h1 --right", "wait --url 172", "back", "forward", "reload",
		"tab list", "tab new http://" + allowed + "/", "tab 0", "tab close 1", "frame iframe", "get text p", "frame main",
		"dialog status", "cookies", "cookies set k v", "cookies clear", "storage local set k v", "storage local get k",
		"requests", `set headers '{"X-A":"1"}'`, "set credentials u p", "set offline on", "set offline off",
		"set viewport 800 600", "snapshot -d 2", "snapshot -s body", "set useragent r5", "set media dark", "set geo 1 2", "console", "errors",
	} {
		run("-s " + id + " " + c)
	}

	// Egress: a target outside WORKER_EGRESS_ALLOW and the worker itself are
	// refused by the proxy; reaching either would mean the page went direct.
	run("-s " + id + " open http://" + denied + "/")
	run(fmt.Sprintf("-s %s open http://%s/", id, ln.Addr()))
	run(fmt.Sprintf("-s %s eval \"fetch('http://%s/').then(()=>'reached',e=>String(e))\"", id, ln.Addr()))
	if n := workerHits.Load(); n != 0 {
		t.Errorf("a page reached the worker's own address %d time(s)", n)
	}
	if logs := docker(t, "logs", deniedName); strings.Contains(logs, "GET /") {
		t.Errorf("a target outside the egress allowlist was reached directly:\n%s", logs)
	}

	r = run("-s " + id + " close")
	if r.failed || len(sessionContainers(id)) != 0 || mgr.ActiveCount() != 0 {
		t.Fatalf("close: %s; containers=%v execs=%d", r.out, sessionContainers(id), mgr.ActiveCount())
	}

	// Idle expiry removes the container.
	r = run("open http://" + allowed + "/")
	id2 := regexp.MustCompile(`session: (b-[0-9a-f]{32})`).FindStringSubmatch(r.out)[1]
	if len(sessionContainers(id2)) != 1 {
		t.Fatal("second session has no container")
	}
	deadline := time.Now().Add(20 * time.Second)
	for len(sessionContainers(id2)) != 0 && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	if n := len(sessionContainers(id2)); n != 0 || a.count() != 0 {
		t.Fatalf("after idle expiry: containers=%d sessions=%d", n, a.count())
	}
	t.Logf("idle expiry removed session %s", id2)

	// A container killed mid-session frees the session promptly.
	r = run("open http://" + allowed + "/")
	idk := regexp.MustCompile(`session: (b-[0-9a-f]{32})`).FindStringSubmatch(r.out)[1]
	kc := sessionContainers(idk)
	if len(kc) != 1 {
		t.Fatal("crash session has no container")
	}
	if insp := docker(t, "inspect", kc[0]); strings.Contains(insp, strings.TrimPrefix(idk, "b-")) {
		t.Fatal("session id exposed in docker inspect")
	}
	docker(t, "kill", kc[0])
	deadline = time.Now().Add(10 * time.Second)
	for (len(sessionContainers(idk)) != 0 || a.count() != 0 || mgr.ActiveCount() != 0) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if n := len(sessionContainers(idk)); n != 0 || a.count() != 0 || mgr.ActiveCount() != 0 {
		t.Fatalf("after kill: containers=%d sessions=%d execs=%d", n, a.count(), mgr.ActiveCount())
	}
	t.Logf("killed container freed session %s", idk)

	// Worker "killed" with a live session: the next start's sweep removes it.
	r = run("open http://" + allowed + "/")
	id3 := regexp.MustCompile(`session: (b-[0-9a-f]{32})`).FindStringSubmatch(r.out)[1]
	if len(sessionContainers(id3)) != 1 {
		t.Fatal("third session has no container")
	}
	// The reconcile also removes every stopped oasm-managed container on this
	// engine; refuse to touch someone else's.
	if foreign := docker(t, "ps", "-aq", "--filter", "label=oasm-managed=true", "--filter", "status=exited"); foreign != "" {
		t.Skipf("stopped oasm-managed containers on this engine would be removed by the sweep: %s", foreign)
	}
	rt2, err := runtime.NewDockerRuntime("", net.JoinHostPort(gw, "26276"), 26276, "", network)
	if err != nil {
		t.Fatal(err)
	}
	rep := reconcileStartupOrphans(ctx, rt2, owner, 30*time.Second)
	if n := len(sessionContainers(id3)); n != 0 || rep.OwnRunningRemoved != 1 {
		t.Fatalf("startup sweep: report %+v, %d container(s) left", rep, n)
	}
	t.Logf("startup sweep: %+v", rep)
}

func assertJPEG(t *testing.T, what string, b []byte) {
	t.Helper()
	if !bytes.HasPrefix(b, []byte{0xFF, 0xD8, 0xFF}) {
		t.Errorf("%s: Browser-tab image is not a JPEG (%d bytes)", what, len(b))
	}
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i] + " …"
	}
	return s
}
