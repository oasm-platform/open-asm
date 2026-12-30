package worker

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"oasm-worker/internal/config"
	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/grpcclient"
)

// An engine that is installed but cannot be used is not a missing one: the
// commands must not move to the host on their own.
func TestAutoSandboxStaysClosedOnAnUnusableEngine(t *testing.T) {
	for _, name := range []string{"permission denied", "stopped, socket left", "engine drops connections"} {
		t.Run(name, func(t *testing.T) {
			// t.TempDir carries the test's name, too long for a socket path.
			dir, err := os.MkdirTemp("", "s")
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(dir)
			sock := filepath.Join(dir, "d.sock")
			l, err := net.Listen("unix", sock)
			if err != nil {
				t.Fatal(err)
			}
			switch name {
			case "permission denied":
				defer l.Close()
				if err := os.Chmod(sock, 0); err != nil {
					t.Fatal(err)
				}
			case "stopped, socket left":
				l.(*net.UnixListener).SetUnlinkOnClose(false)
				l.Close()
			default:
				defer l.Close()
				go func() {
					for {
						c, err := l.Accept()
						if err != nil {
							return
						}
						c.Close()
					}
				}()
			}
			t.Setenv("WORKER_DOCKER_HOST", "unix://"+sock)
			t.Setenv("WORKER_TOKEN_FILE", filepath.Join(t.TempDir(), "tok"))
			client, err := grpcclient.NewClient("key", "passthrough:///unused", &testLogger{})
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			events := make(chan TuiEvent, 64)
			_, cmd := setupAgentSandbox(context.Background(), &config.Config{Mode: "node", AgentSandbox: config.AgentSandboxAuto}, t.TempDir(), client, NewTuiLogger(events, "System"))
			close(events)
			if cmd == nil {
				t.Error("commands run on the host")
			}
		})
	}
}

// The profile's secrets reach neither core and the agent nor the worker's log.
func TestAgentToolMasksItsSecrets(t *testing.T) {
	const secret = "s3cr3t-api-key-value"
	core := &captureSender{}
	send := maskedSender(core.send, `{"api_key":"`+secret+`"}`)
	old := swapImageBackoff(execution.NewImageBackoff())
	t.Cleanup(func() { imageBackoff = old })
	proxy := connector.NewProxy()
	ch := make(chan connector.ResultMsg, 4)
	proxy.Register("e1", ch)
	ch <- connector.ResultMsg{Data: []byte("sent " + secret)}
	proxy.SetConnectorError("e1", "401 for key "+secret)
	proxy.MarkDone("e1")
	proxy.OnConnectorDown("e1")
	events := make(chan TuiEvent, 64)
	drainAgentTool(context.Background(), "sess", "e1", "img", time.Minute, time.Minute, nil, proxy, ch, send, NewTuiLogger(events, "AgentTool"))
	close(events)
	for e := range events {
		if strings.Contains(e.Message, secret) {
			t.Errorf("secret in the log: %s", e.Message)
		}
	}
	if all := fmt.Sprint(core.get()); strings.Contains(all, secret) || !strings.Contains(all, "401 for key ***") {
		t.Errorf("sent to core: %s", all)
	}
}
