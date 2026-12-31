package worker

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"oasm-worker/internal/config"
	"oasm-worker/internal/grpcclient"
)

// fakeEngine answers what the sandbox asks a Docker engine at startup.
func fakeEngine(t *testing.T, pingStatus int) string {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/_ping"):
			w.Header().Set("Api-Version", "1.44")
			w.WriteHeader(pingStatus)
		case strings.HasSuffix(r.URL.Path, "/containers/json"):
			_, _ = w.Write([]byte("[]"))
		case strings.HasSuffix(r.URL.Path, "/info"), strings.Contains(r.URL.Path, "/images/"):
			_, _ = w.Write([]byte("{}"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ts.Close)
	return "tcp://" + strings.TrimPrefix(ts.URL, "http://")
}

func TestSetupAgentSandbox(t *testing.T) {
	const (
		host    = "host"
		sandbox = "sandbox"
		refused = "refused"
	)
	present, failing := fakeEngine(t, http.StatusOK), fakeEngine(t, http.StatusInternalServerError)
	absent := "unix://" + filepath.Join(t.TempDir(), "docker.sock")
	for _, c := range []struct {
		name, mode, engine string
		sandbox            config.AgentSandboxMode
		want               string
	}{
		{"auto, engine", "node", present, config.AgentSandboxAuto, sandbox},
		{"auto, no engine", "node", absent, config.AgentSandboxAuto, host},
		{"auto, engine fails", "node", failing, config.AgentSandboxAuto, refused},
		{"auto, cli mode", "cli", present, config.AgentSandboxAuto, host},
		{"true, engine", "node", present, config.AgentSandboxOn, sandbox},
		{"true, no engine", "node", absent, config.AgentSandboxOn, refused},
		{"true, engine fails", "node", failing, config.AgentSandboxOn, refused},
		{"true, cli mode", "cli", present, config.AgentSandboxOn, refused},
		{"false, engine", "node", present, config.AgentSandboxOff, host},
		{"false, no engine", "node", absent, config.AgentSandboxOff, host},
		{"false, engine fails", "node", failing, config.AgentSandboxOff, host},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv("WORKER_DOCKER_HOST", c.engine)
			t.Setenv("WORKER_TOKEN_FILE", filepath.Join(t.TempDir(), ".worker-token"))
			client, err := grpcclient.NewClient("key", "passthrough:///unused", &testLogger{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = client.Close() })
			events := make(chan TuiEvent, 64)

			sb, cmd := setupAgentSandbox(context.Background(), &config.Config{Mode: c.mode, AgentSandbox: c.sandbox}, t.TempDir(), client, NewTuiLogger(events, "System"))

			got := sandbox
			var refusal string
			switch cmd := cmd.(type) {
			case nil:
				got = host
			case unavailableSandbox:
				got, refusal = refused, cmd.err.Error()
			}
			if got != c.want || (sb != nil) != (c.want == sandbox) {
				t.Fatalf("agent commands: %s (sandbox built: %v), want %s", got, sb != nil, c.want)
			}
			if named := strings.Contains(refusal, "WORKER_AGENT_SANDBOX=false"); got == refused && named != (c.sandbox == config.AgentSandboxAuto) {
				t.Errorf("refusal %q names the opt-out = %v; want it in auto mode only", refusal, named)
			}
			close(events)
			warned := false
			for e := range events {
				warned = warned || e.ActivityLevel == "warning" && strings.Contains(e.Message, "can read its files")
			}
			if warned != (c.want == host) {
				t.Errorf("warned about host commands = %v, want %v", warned, c.want == host)
			}
		})
	}
}

// A session that merely idles must not keep a new one out.
func TestSandboxSessions_AnIdleSessionMakesRoom(t *testing.T) {
	rec := &releaseRecorder{}
	s := newSandboxSessions(1<<40, 2, rec.release)
	s.begin("running")
	s.begin("idle")
	s.end("idle")

	if ok, isNew := s.begin("next"); !ok || !isNew {
		t.Fatalf("begin = %v, %v; want the idle session to make room", ok, isNew)
	}
	waitUntil(t, func() bool { return len(rec.released()) == 1 })
	if got := rec.released()[0]; got != "idle" {
		t.Fatalf("released %q, want idle", got)
	}
	if ok, _ := s.begin("one too many"); ok {
		t.Fatal("a session was allowed over the cap with every other one running")
	}
}
