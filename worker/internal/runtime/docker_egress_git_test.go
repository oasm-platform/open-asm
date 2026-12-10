package runtime

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"oasm-worker/internal/egress"
)

// git (the gitleaks/trivy clone path) must get through the egress proxy with
// the env buildContainerEnv injects and no terminal prompt (#944). A token in
// the username slot alone made git ask for the proxy password and abort.
// https covers the CONNECT tunnel, the path a real GitHub clone takes.
func TestBuildContainerEnvGitThroughEgress(t *testing.T) {
	t.Run("http", func(t *testing.T) { testGitThroughEgress(t, false) })
	t.Run("https", func(t *testing.T) { testGitThroughEgress(t, true) })
}

func testGitThroughEgress(t *testing.T, useTLS bool) {
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}

	// Dumb-HTTP repo: enough for ls-remote, no git-http-backend needed.
	repo := filepath.Join(t.TempDir(), "repo.git")
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command(gitBin, args...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "HOME="+t.TempDir())
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-q", "--bare", repo)
	run("-C", repo, "update-server-info")

	// 127.0.0.2, not 127.0.0.1: the injected NO_PROXY lists 127.0.0.1, and
	// the request has to go through the proxy to exercise its auth.
	lis, err := net.Listen("tcp", "127.0.0.2:0")
	if err != nil {
		t.Skipf("cannot bind 127.0.0.2: %v", err)
	}
	backend := &httptest.Server{Listener: lis, Config: &http.Server{Handler: http.FileServer(http.Dir(repo))}}
	gitEnv := []string{"GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_ASKPASS=", "SSH_ASKPASS=", "HOME=" + t.TempDir(), "PATH=" + os.Getenv("PATH")}
	if useTLS {
		backend.StartTLS()
		// Self-signed httptest cert; the proxy only tunnels it.
		gitEnv = append(gitEnv, "GIT_SSL_NO_VERIFY=1")
	} else {
		backend.Start()
	}
	defer backend.Close()

	const token = "exec-tok-git"
	var authed atomic.Int32
	auth := func(got string) (string, bool) {
		if got == token {
			authed.Add(1)
			return "exec-test", true
		}
		return "", false
	}
	srv, err := egress.NewServer("127.0.0.1:0", auth, egress.Options{Allow: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	go func() { _ = srv.Serve(t.Context()) }()

	spec := JobSpec{JobID: "j-git", Tool: "gitleaks", ConnectorToken: token}
	env := buildContainerEnv(spec, "127.0.0.1:26276", "legacy", "exec-1", EgressConfig{Addr: srv.Addr().String(), Enabled: true})

	cmd := exec.Command(gitBin, "ls-remote", backend.URL)
	cmd.Env = append(env, gitEnv...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git ls-remote through egress proxy: %v\n%s", err, out)
	}
	if strings.Contains(string(out), "Password") || authed.Load() == 0 {
		t.Fatalf("request did not authenticate at the proxy (auth hits %d): %s", authed.Load(), out)
	}
}
